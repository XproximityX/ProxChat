/**
 * The server-signed revocation list (cached, and gossiped over BLE), the receipts a revoked phone sends back, and
 * redeeming a Perpetual Escrow Key, which that list can take away again.
 */
import * as SecureStore from 'expo-secure-store';
import nacl from 'tweetnacl';
import { API_BASE_URL } from '../config/serverEndpoints';
import { LEASE_PUBLIC_KEY } from '../config/leaseKey';
import { accountTag } from '../mesh/pinTag';
import { getDevice, readAccount, updateAccount } from './account';
import { fromBase64, leaseTier, parsePerpetualKey, toBytes, verifyLease } from './lease';

export interface RevocationList {
  /** Server time of the list's last change; 0 = nothing was ever revoked. */
  version: number;
  /** accountTag() of every revoked account. */
  revokedHashes: string[];
  /** Base64 Ed25519 signature. */
  signature: string;
}

export interface RevocationAck {
  accountHash: string;
  deviceId: string;
  ackedAt: number;
}

interface Store {
  list: RevocationList | null;
  /** Account hashes revoked on this phone: their escrow keys never work here again, also after pruning. */
  burnedAccountHashes: string[];
  /** Receipts the server has not confirmed yet. */
  acks: RevocationAck[];
}

const STORE_KEY = 'proxchat_revocations_v1';
const RELAY_AGAIN_MS = 60000;

let store: Store | null = null;
const listeners = new Set<() => void>();

/** Must match revocationList in Server src/escrow.ts. */
const crlPayload = (l: RevocationList) => JSON.stringify(['crl-v1', l.version, l.revokedHashes]);

function verifyList(value: unknown, publicKey = LEASE_PUBLIC_KEY): value is RevocationList {
  const l = value as RevocationList | null | undefined;
  if (!l || !Number.isSafeInteger(l.version) || l.version <= 0 || typeof l.signature !== 'string' ||
      !Array.isArray(l.revokedHashes) || !l.revokedHashes.every((h) => /^[0-9a-f]{8}$/.test(h))) return false;
  try {
    return nacl.sign.detached.verify(toBytes(crlPayload(l)), fromBase64(l.signature), fromBase64(publicKey));
  } catch {
    return false;
  }
}

async function load(): Promise<Store> {
  if (store) return store;
  const raw = await SecureStore.getItemAsync(STORE_KEY); // a read error throws: never overwrite what we cannot read
  let saved: Partial<Store> = {};
  try {
    saved = raw ? JSON.parse(raw) : {};
  } catch {}
  store ??= { list: saved.list ?? null, burnedAccountHashes: saved.burnedAccountHashes ?? [], acks: saved.acks ?? [] };
  return store;
}

const save = (next: Store) => {
  store = next;
  return SecureStore.setItemAsync(STORE_KEY, JSON.stringify(next)).catch(() => {});
};

/** Changes run one at a time. */
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => {});
  return next;
}

export const currentList = () => store?.list ?? null;
export const revocationVersion = () => store?.list?.version ?? 0;
export const pendingAcks = () => store?.acks ?? [];

/** Called when a revocation took Pro away from this phone. */
export function onSteppedDown(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Applies the cached list to the stored account. */
async function enforce() {
  const s = await load();
  const account = await readAccount();
  if (!s.list || !account) return;
  const hash = accountTag(account.lease.accountId);
  if (!s.list.revokedHashes.includes(hash)) return;
  const { version } = s.list;
  const isNew = !s.burnedAccountHashes.includes(hash);
  // A lease the server signed after the list is newer authority (a re-granted plan) and stays.
  const lost = Boolean(account.perpetualKey) || (account.lease.tier === 'PRO' && account.lease.renewedAt <= version &&
    (account.voidBefore ?? 0) < account.lease.renewedAt);

  // Burn first: a crash in between must not leave the key redeemable.
  if (isNew) await save({ ...s, burnedAccountHashes: [...s.burnedAccountHashes, hash] });
  await updateAccount((a) =>
    a.perpetualKey || (a.voidBefore ?? 0) < version
      ? { ...a, perpetual: false, perpetualKey: undefined, voidBefore: version }
      : a,
  );
  if (!isNew && !lost) return;
  const { deviceId } = await getDevice();
  const latest = await load();
  await save({ ...latest, acks: [...latest.acks.filter((a) => a.accountHash !== hash), { accountHash: hash, deviceId, ackedAt: Date.now() }] });
  listeners.forEach((l) => l());
  flushAcks();
}

export const enforceRevocations = () => serial(enforce).catch(() => {});

/** A list from the server or from a BLE neighbour. Only a validly signed one that is not older counts. */
export const applyRevocationList = (incoming: unknown) =>
  serial(async () => {
    const s = await load();
    const known = s.list?.version ?? 0;
    const version = Number((incoming as RevocationList | null | undefined)?.version);
    // The heartbeat repeats the same list every 1.5 s: nothing to verify or apply again.
    if (!(version > known) || !verifyList(incoming)) return;
    const { revokedHashes, signature } = incoming;
    await save({ ...s, list: { version, revokedHashes, signature } });
    await enforce();
  }).catch(() => {});

async function postAck(ack: RevocationAck): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${API_BASE_URL}/auth/revocation-ack`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ack),
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

let flushing = false;

/** Sends our own receipts directly; they stay queued until the server takes them. */
export async function flushAcks() {
  if (flushing) return;
  flushing = true;
  try {
    for (const ack of (await load()).acks) {
      if (!(await postAck(ack))) continue;
      await serial(async () => {
        const s = await load();
        await save({ ...s, acks: s.acks.filter((a) => a.accountHash !== ack.accountHash || a.ackedAt !== ack.ackedAt) });
      });
    }
  } catch {
  } finally {
    flushing = false;
  }
}

const relayed = new Map<string, number>();

/** A neighbour's receipt heard over BLE: pass it on if we can reach the server. */
export async function relayAck(ack: RevocationAck) {
  const key = `${ack.accountHash}|${ack.deviceId}|${ack.ackedAt}`;
  if (Date.now() - (relayed.get(key) ?? 0) < RELAY_AGAIN_MS) return;
  if (relayed.size >= 64) relayed.clear();
  relayed.set(key, Date.now());
  if (!(await postAck(ack))) relayed.delete(key);
}

/** Checked entirely on the phone, against the public key built into the app. */
export const redeemEscrowKey = (text: string): Promise<{ ok: true } | { ok: false; error: string }> =>
  serial(async () => {
    const key = text.replace(/\s+/g, '');
    const parsed = parsePerpetualKey(key);
    if (!parsed) return { ok: false as const, error: 'This escrow key is not valid' };
    const account = await readAccount();
    if (!account || !verifyLease(account.lease)) {
      return { ok: false as const, error: 'Connect to the internet once to verify this account.' };
    }
    if (parsed.accountId !== account.lease.accountId) {
      return { ok: false as const, error: `This key belongs to ${parsed.accountId}` };
    }
    const s = await load();
    const hash = accountTag(parsed.accountId);
    if (s.burnedAccountHashes.includes(hash) || s.list?.revokedHashes.includes(hash)) {
      return { ok: false as const, error: 'This escrow key has been revoked' };
    }
    const next = await updateAccount((a) => ({ ...a, perpetual: true, perpetualKey: key }));
    if (!next || leaseTier(next) !== 'pro') {
      return { ok: false as const, error: 'Key saved, but this device is over the account’s device limit.' };
    }
    return { ok: true as const };
  });
