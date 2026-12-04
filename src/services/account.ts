import { Platform } from 'react-native';
import * as SecureStore from 'expo-secure-store';
import { API_BASE_URL, PROXNODE_HOST } from '../config/serverEndpoints';
import { Session, parseTier, utcDay } from '../types/session';
import { Lease, LeaseState, checkClock, isLease, leaseMaxDevices, leaseTier, verifyLease } from './lease';

const ACCOUNT_KEY = 'proxchat_account_v2';
const DEVICE_KEY = 'proxchat_device_id_v1';
/** Username + password store of older builds. */
const LEGACY_KEY = 'voice_saved_credentials_v1';
/** A renewal that changes nothing but its timestamps is written this seldom (the heartbeat renews every 1.5 s). */
const RENEWAL_WRITE_MS = 60 * 60 * 1000;

export type AuthOp = 'register' | 'login' | 'recover' | 'refresh';

export interface AuthResult {
  ok: boolean;
  /** HTTP status, or 0 when the server could not be reached. */
  status: number;
  /** Why a refresh was refused: 'device_limit' | 'account_removed' | 'sign_in'. */
  code?: string;
  authToken?: string;
  username?: string;
  tier?: 'free' | 'pro';
  wanRemainingSec?: number | null;
  lease?: Lease;
  /** Renews the session without the PIN; useless once the PIN changes or the device is dropped. */
  deviceKey?: string;
  recoveryKey?: string;
  error?: string;
}

export interface StoredAccount extends LeaseState {
  username: string;
  deviceKey: string;
  /** An older account whose password, not a numeric PIN, unlocks it. */
  textPin?: boolean;
  /** Exit was tapped: ask for the PIN. */
  locked: boolean;
  /** Why the server dropped this device; only a new sign-in clears it. */
  revoked?: string;
  lastUnlockedDay: string;
  wanRemainingSec?: number | null;
  /** UTC day wanRemainingSec was valid for. */
  wanDay?: string;
}

/** Server reply, or the same fields relayed by a gateway. */
export function parseAuth(status: number, data: Record<string, unknown>): AuthResult {
  const token = data.authToken ?? data.token;
  if (status < 200 || status >= 300 || typeof token !== 'string' || !isLease(data.lease)) {
    return {
      ok: false,
      status,
      code: typeof data.code === 'string' ? data.code : undefined,
      error: typeof data.error === 'string' ? data.error : 'Rejected by server',
    };
  }
  // Also checks replies relayed by a nearby device, which is not the server.
  if (!verifyLease(data.lease)) return { ok: false, status, error: 'Server lease signature is not valid' };
  return {
    ok: true,
    status,
    authToken: token,
    username: String(data.username ?? ''),
    tier: parseTier(data.tier),
    wanRemainingSec: typeof data.wanRemainingSec === 'number' ? data.wanRemainingSec : null,
    lease: data.lease,
    deviceKey: String(data.deviceKey ?? ''),
    recoveryKey: typeof data.recoveryKey === 'string' ? data.recoveryKey : undefined,
  };
}

export async function authRequest(op: AuthOp, body: object, timeoutMs = 6000): Promise<AuthResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${API_BASE_URL}/auth/${op}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    return parseAuth(res.status, await res.json());
  } catch {
    return { ok: false, status: 0, error: 'Server unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

export type RedeemResult = { ok: true; lease?: Lease } | { ok: false; error: string };

/** Spends a voucher on this account. The server returns a new lease because we prove this device is signed in. */
export async function redeemVoucher(account: StoredAccount, code: string): Promise<RedeemResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${API_BASE_URL}/auth/redeem-voucher`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...(await refreshBody(account)), code }),
      signal: controller.signal,
    });
    const data = await res.json();
    if (!res.ok) return { ok: false, error: String(data.error ?? 'Rejected by server') };
    return { ok: true, lease: isLease(data.lease) ? data.lease : undefined };
  } catch {
    return { ok: false, error: 'Redeeming a voucher needs an internet connection' };
  } finally {
    clearTimeout(timer);
  }
}

export type EscrowResult = { ok: true; key: string } | { ok: false; error: string };

/** The Perpetual Escrow Key of a T3 account, to keep for use without any server. */
export async function fetchEscrowKey(account: StoredAccount): Promise<EscrowResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`${API_BASE_URL}/auth/escrow-key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(await refreshBody(account)),
      signal: controller.signal,
    });
    const data = await res.json();
    if (!res.ok) return { ok: false, error: String(data.error ?? 'Rejected by server') };
    if (data.released && typeof data.escrowKey === 'string') return { ok: true, key: data.escrowKey };
    const until = Number(data.holdUntil);
    return {
      ok: false,
      error: until > 0
        ? `Your escrow key is held until ${new Date(until).toLocaleDateString()} (card payment clearing).`
        : 'Your escrow key has not been approved yet. Contact support.',
    };
  } catch {
    return { ok: false, error: 'Getting your escrow key needs an internet connection' };
  } finally {
    clearTimeout(timer);
  }
}

export async function getDevice(): Promise<{ deviceId: string; deviceLabel: string }> {
  let deviceId = await SecureStore.getItemAsync(DEVICE_KEY).catch(() => null);
  if (!deviceId) {
    // Only has to be unique: the server's deviceKey is what authenticates.
    deviceId = `d-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    await SecureStore.setItemAsync(DEVICE_KEY, deviceId);
  }
  const model = (Platform.constants as { Model?: string }).Model;
  return { deviceId, deviceLabel: `${Platform.OS} ${model ?? ''}`.trim() };
}

/** Last value read or written: the heartbeat must not hit the keychain every 1.5 s. */
let cached: StoredAccount | null = null;

export async function readAccount(): Promise<StoredAccount | null> {
  if (cached) return cached;
  try {
    const raw = await SecureStore.getItemAsync(ACCOUNT_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    cached = parsed && isLease(parsed.lease) ? parsed : null;
    return cached;
  } catch {
    return null;
  }
}

/** Updates run one at a time, so a renewal and a lock cannot overwrite each other. */
let queue: Promise<unknown> = Promise.resolve();
function serial<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => {});
  return next;
}

const write = (account: StoredAccount) => {
  cached = account;
  return SecureStore.setItemAsync(ACCOUNT_KEY, JSON.stringify(account)).catch(() => {});
};

export const updateAccount = (change: (a: StoredAccount) => StoredAccount) =>
  serial(async () => {
    const current = await readAccount();
    if (!current) return null;
    const next = change(current);
    if (next !== current) await write(next);
    return next;
  });

/** Stores a successful sign-in. */
export const saveSignIn = (result: AuthResult) =>
  serial(async () => {
    const lease = result.lease!;
    const previous = await readAccount();
    // Signing in again must not lose a redeemed escrow key.
    const kept = previous?.lease.accountId === lease.accountId
      ? { perpetual: previous.perpetual, perpetualKey: previous.perpetualKey, voidBefore: previous.voidBefore }
      : {};
    const account: StoredAccount = {
      ...kept,
      username: result.username || lease.callsign || lease.accountId,
      deviceKey: result.deviceKey ?? '',
      lease,
      clockHigh: Date.now(),
      locked: false,
      lastUnlockedDay: utcDay(),
      wanRemainingSec: result.wanRemainingSec ?? null,
      wanDay: utcDay(),
    };
    await write(account);
    await SecureStore.deleteItemAsync(LEGACY_KEY).catch(() => {}); // held a plain password
    return account;
  });

/** A Lifetime lease's expiry moves with every renewal, so only a Monthly one counts as a change. */
const essence = (l: Lease) => JSON.stringify([l.tier, l.planType, l.maxDevices, l.pinHash, l.allowedDeviceIds,
  l.issuedAt, l.planType === 'MONTHLY' ? l.tierExpiresAt : 0]);

/** A lease from the server: it also lifts a clock or duplicate step-down. Returns the tier it grants. */
export async function renewLease(lease: Lease): Promise<'free' | 'pro'> {
  const state: LeaseState = { lease, clockHigh: Date.now(), clockBad: false, demoted: false };
  const stored = await updateAccount((a) => {
    if (a.lease.accountId !== lease.accountId) return a;
    // A lease voided by a revocation list is replaced at once.
    const voided = a.lease.renewedAt <= (a.voidBefore ?? 0);
    const same = !voided && !a.clockBad && !a.demoted && essence(a.lease) === essence(lease) &&
      lease.renewedAt - a.lease.renewedAt < RENEWAL_WRITE_MS;
    // The signature is only checked when the lease would be stored. An older one cannot replace a newer one.
    if (same || !verifyLease(lease) || (verifyLease(a.lease) && lease.renewedAt < a.lease.renewedAt)) return a;
    return { ...a, ...state };
  });
  return stored ? leaseTier(stored) : 'free';
}

/** Advances the clock high-water mark and returns the account as it stands now. */
export const touchClock = () =>
  updateAccount((a) => {
    const next = checkClock(a);
    return next.clockBad !== Boolean(a.clockBad) || next.clockHigh - a.clockHigh > 5 * 60 * 1000 ? next : a;
  });

export const refreshBody = async (account: StoredAccount): Promise<object> => ({
  ...(await getDevice()),
  accountId: account.lease.accountId,
  deviceKey: account.deviceKey,
});

export const forgetAccount = () =>
  serial(async () => {
    cached = null;
    await SecureStore.deleteItemAsync(ACCOUNT_KEY).catch(() => {});
    await SecureStore.deleteItemAsync(LEGACY_KEY).catch(() => {});
  });

/** Username of an older build's saved login, to prefill the sign-in form. */
export async function legacyUsername(): Promise<string> {
  try {
    return String(JSON.parse((await SecureStore.getItemAsync(LEGACY_KEY)) ?? '{}').username ?? '');
  } catch {
    return '';
  }
}

/** A session from the stored lease, without the network; HomeScreen gets a server token afterwards. */
export function sessionFrom(account: StoredAccount, deviceTag: string): Session {
  return {
    serverIp: PROXNODE_HOST,
    username: account.username,
    authToken: 'offline-authenticated',
    tier: leaseTier(checkClock(account)),
    wanRemainingSec: account.wanDay === utcDay() ? account.wanRemainingSec ?? null : null,
    accountId: account.lease.accountId,
    issuedAt: account.lease.issuedAt,
    maxDevices: leaseMaxDevices(account),
    deviceTag,
  };
}
