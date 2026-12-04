/** T0 relay (no account), T1 free, T2 pro. */
export type Tier = 'relay' | 'free' | 'pro';

export interface Session {
  serverIp: string;
  username: string;
  authToken: string;
  tier: Tier;
  /** Free WAN seconds left for the UTC day; null = not metered. */
  wanRemainingSec: number | null;
  /** PX account and sign-in time from the lease; absent for a relay. */
  accountId?: string;
  issuedAt?: number;
  maxDevices?: number;
  /** Suffix that tells this device apart on air from others with the same callsign. */
  deviceTag?: string;
}

export const FREE_WAN_SEC = 1800;
export const FREE_CHANNELS = ['Alpha', 'Bravo'];
export const MAX_FREE_PER_CHANNEL = 4;
export const MAX_CUSTOM_CHANNELS = 8;

export const isFreeChannel = (name: string) =>
  FREE_CHANNELS.some((c) => c.toLowerCase() === name.trim().toLowerCase());

export const utcDay = () => new Date().toISOString().slice(0, 10);

/** Servers older than the tier system send no tier; every account was pro then. */
export const parseTier = (value: unknown): 'free' | 'pro' => (value === 'free' ? 'free' : 'pro');

/** Placeholders for "no server session": never sent to the server. */
export const LOCAL_TOKENS = ['', 'offline-authenticated', 'relay-only'];
