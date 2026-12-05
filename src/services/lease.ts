/**
 * Rules of the server-signed lease while offline. The server signs with Ed25519; the app checks the signature against
 * its built-in public key before it trusts the tier, the device limit or the expiry date.
 */
import nacl from 'tweetnacl';
import { LEASE_PUBLIC_KEY } from '../config/leaseKey';
import { utf8Binary } from './pinHash';

export interface Lease {
  accountId: string;
  callsign: string;
  pinHash: string;
  tier: 'FREE' | 'PRO';
  planType: 'FREE' | 'MONTHLY' | 'LIFETIME';
  maxDevices: number;
  allowedDeviceIds: string[];
  /** When this device signed in. Of too many phones on one account, the oldest yields. */
  issuedAt: number;
  /** Server time of the last renewal. */
  renewedAt: number;
  /** 0 for Free. */
  tierExpiresAt: number;
  /** Base64 Ed25519 signature. */
  sig: string;
}

export interface LeaseState {
  lease: Lease;
  /** Latest wall-clock time seen since the last renewal. */
  clockHigh: number;
  /** The clock went back more than a day: no Pro until the server renews. */
  clockBad?: boolean;
  /** More devices of this account than its plan allows were heard over BLE, and this one signed in first. */
  demoted?: boolean;
  /** A Perpetual Escrow Key was redeemed: T3 with no expiry, for as long as the key verifies. */
  perpetual?: boolean;
  perpetualKey?: string;
  /** A revocation list of this server time voided every lease signed before it. */
  voidBefore?: number;
}

const CLOCK_SLACK_MS = 24 * 60 * 60 * 1000;

export const toBytes = (binary: string) => Uint8Array.from(binary, (c) => c.charCodeAt(0));
export const fromBase64 = (text: string) => toBytes(atob(text));

/** Must match leasePayload in Server src/accounts.ts. */
const payload = (l: Lease) =>
  JSON.stringify(['lease-v2', l.accountId, l.callsign, l.pinHash, l.tier, l.planType, l.maxDevices,
    l.allowedDeviceIds, l.issuedAt, l.renewedAt, l.tierExpiresAt]);

/** Verification is slow in pure JS and the same lease is read often. */
const verified = new Map<string, boolean>();

export function verifyLease(lease: Lease, publicKey = LEASE_PUBLIC_KEY): boolean {
  const message = payload(lease);
  const key = `${publicKey}|${lease.sig}|${message}`;
  let ok = verified.get(key);
  if (ok === undefined) {
    try {
      ok = nacl.sign.detached.verify(toBytes(utf8Binary(message)), fromBase64(lease.sig), fromBase64(publicKey));
    } catch {
      ok = false; // not base64, or the wrong length
    }
    if (verified.size >= 16) verified.clear();
    verified.set(key, ok);
  }
  return ok;
}

export function checkClock<T extends LeaseState>(state: T, now = Date.now()): T {
  const clockBad = Boolean(state.clockBad) || now < state.clockHigh - CLOCK_SLACK_MS;
  return { ...state, clockBad, clockHigh: Math.max(state.clockHigh, now) };
}

export interface PerpetualKey {
  accountId: string;
  maxDevices: number;
}

const parsedKeys = new Map<string, PerpetualKey | null>();

/** `PX-PERP:<accountId>:<maxDevices>:<base64url signature>`, as made by escrowKey in Server src/escrow.ts. */
export function parsePerpetualKey(key: string, publicKey = LEASE_PUBLIC_KEY): PerpetualKey | null {
  const cacheKey = `${publicKey}|${key}`;
  let result = parsedKeys.get(cacheKey);
  if (result !== undefined) return result;
  result = null;
  const m = /^(PX-PERP:(PX-\d{6}):([1-8])):([A-Za-z0-9_-]{86})$/.exec(key);
  if (m) {
    try {
      const signature = fromBase64(`${m[4].replace(/-/g, '+').replace(/_/g, '/')}==`);
      if (nacl.sign.detached.verify(toBytes(m[1]), signature, fromBase64(publicKey))) {
        result = { accountId: m[2], maxDevices: Number(m[3]) };
      }
    } catch {}
  }
  if (parsedKeys.size >= 16) parsedKeys.clear();
  parsedKeys.set(cacheKey, result);
  return result;
}

/** The redeemed escrow key, if it is genuine and made for the stored account. */
export function perpetualOf({ lease, perpetualKey }: LeaseState): PerpetualKey | null {
  const key = perpetualKey ? parsePerpetualKey(perpetualKey) : null;
  return key && verifyLease(lease) && key.accountId === lease.accountId ? key : null;
}

/** The signed lease itself grants Pro, apart from its expiry date and the clock. */
const leaseGrants = ({ lease, voidBefore = 0 }: LeaseState) =>
  verifyLease(lease) && lease.tier === 'PRO' && lease.renewedAt > voidBefore;

export function leaseTier(state: LeaseState, now = Date.now()): 'free' | 'pro' {
  if (state.demoted) return 'free';
  if (perpetualOf(state)) return 'pro'; // no expiry, so the clock does not matter
  return leaseGrants(state) && !state.clockBad && now < state.lease.tierExpiresAt ? 'pro' : 'free';
}

/** T3 LIFETIME, as opposed to a monthly T2 PRO. */
export const isLifetime = (state: LeaseState) =>
  leaseTier(state) === 'pro' && (perpetualOf(state) !== null || state.lease.planType !== 'MONTHLY');

/** Concurrent devices the account allows, 1-8. The server's lease knows the current number of seats. */
export function leaseMaxDevices(state: LeaseState): number {
  const key = perpetualOf(state);
  const seats = key && !leaseGrants(state) ? key.maxDevices : verifyLease(state.lease) ? state.lease.maxDevices : 1;
  return Math.min(8, Math.max(1, Math.floor(seats) || 1));
}

/** Shape only; verifyLease decides whether it can be trusted. */
export const isLease = (value: unknown): value is Lease => {
  const l = value as Lease | null | undefined;
  return Boolean(l) && typeof l?.accountId === 'string' && typeof l.pinHash === 'string' &&
    Array.isArray(l.allowedDeviceIds) && typeof l.tierExpiresAt === 'number' && typeof l.sig === 'string';
};
