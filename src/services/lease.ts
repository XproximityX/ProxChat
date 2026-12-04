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
}

const CLOCK_SLACK_MS = 24 * 60 * 60 * 1000;

const toBytes = (binary: string) => Uint8Array.from(binary, (c) => c.charCodeAt(0));
const fromBase64 = (text: string) => toBytes(atob(text));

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

export function leaseTier({ lease, clockBad, demoted }: LeaseState, now = Date.now()): 'free' | 'pro' {
  return verifyLease(lease) && lease.tier === 'PRO' && !clockBad && !demoted && now < lease.tierExpiresAt ? 'pro' : 'free';
}

export const leaseMaxDevices = (lease: Lease) => (verifyLease(lease) ? lease.maxDevices : 1);

/** Shape only; verifyLease decides whether it can be trusted. */
export const isLease = (value: unknown): value is Lease => {
  const l = value as Lease | null | undefined;
  return Boolean(l) && typeof l?.accountId === 'string' && typeof l.pinHash === 'string' &&
    Array.isArray(l.allowedDeviceIds) && typeof l.tierExpiresAt === 'number' && typeof l.sig === 'string';
};
