/**
 * Rules of the server-signed lease while offline. The HMAC signature can only be checked by the server (the phone
 * must not hold the secret), so offline trust rests on the lease being kept in SecureStore.
 */
export interface Lease {
  accountId: string;
  callsign: string;
  pinHash: string;
  tier: 'FREE' | 'PRO';
  planType: 'FREE' | 'MONTHLY' | 'LIFETIME';
  maxDevices: number;
  allowedDeviceIds: string[];
  /** When this device signed in. Of two phones on one account, the older one yields. */
  issuedAt: number;
  /** Server time of the last renewal. */
  renewedAt: number;
  /** 0 for Free. */
  tierExpiresAt: number;
  sig: string;
}

export interface LeaseState {
  lease: Lease;
  /** Latest wall-clock time seen since the last renewal. */
  clockHigh: number;
  /** The clock went back more than a day: no Pro until the server renews. */
  clockBad?: boolean;
  /** A later sign-in of this account was heard over BLE. */
  demoted?: boolean;
}

const CLOCK_SLACK_MS = 24 * 60 * 60 * 1000;

export function checkClock<T extends LeaseState>(state: T, now = Date.now()): T {
  const clockBad = Boolean(state.clockBad) || now < state.clockHigh - CLOCK_SLACK_MS;
  return { ...state, clockBad, clockHigh: Math.max(state.clockHigh, now) };
}

export function leaseTier({ lease, clockBad, demoted }: LeaseState, now = Date.now()): 'free' | 'pro' {
  return lease.tier === 'PRO' && !clockBad && !demoted && now < lease.tierExpiresAt ? 'pro' : 'free';
}

export const isLease = (value: unknown): value is Lease => {
  const l = value as Lease | null | undefined;
  return Boolean(l) && typeof l?.accountId === 'string' && typeof l.pinHash === 'string' &&
    Array.isArray(l.allowedDeviceIds) && typeof l.tierExpiresAt === 'number';
};
