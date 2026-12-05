/**
 * The region -> server -> sub-channel tree, and what this phone remembers about it: joined channels (72 h, or pinned) and
 * the PIN of each server it has unlocked.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as SecureStore from 'expo-secure-store';
import { API_BASE_URL } from '../config/serverEndpoints';
import { isLocalChannel } from '../types/session';

export const REGIONS = ['AU/NZ', 'US/NA', 'UK', 'EU', 'Global'] as const;
export type Region = (typeof REGIONS)[number];
/** Also the names of the landing servers every region has. */
export const CATEGORIES = ['Public', 'Industry & Trades', 'Outdoor & Marine', 'Off-Grid & Lifestyle'] as const;
export type Category = (typeof CATEGORIES)[number];
export type Visibility = 'public' | 'unlisted';

export const MAIN = 'Main';
export const LOBBY = 'Lobby';
const HUB_SEPARATOR = ' · ';
/** Plan limits, enforced by the server. Sub-channels include Main. */
export const MAX_SERVERS_PER_USER = 1;
export const MAX_SUBCHANNELS_PER_SERVER = 8;
export const MAX_SUBCHANNELS_PER_HUB = 32;
/** The mesh carries 24 bytes of a channel name: a longer server name would leave no room for sub-channel names. */
export const MAX_SERVER_NAME = 20;
export const RECENT_MS = 72 * 3600_000;
const SEPARATOR = ' / ';
const REQUEST_TIMEOUT_MS = 6000;

export interface SubChannel {
  id: string;
  name: string;
  /** The LiveKit room and mesh channel name. */
  roomKey: string;
  activeCount: number;
}

export interface VoiceServer {
  id: string;
  name: string;
  region: Region;
  /** One of the permanent Regional Landing Servers. */
  isLandingHub: boolean;
  category: Category;
  visibility: Visibility;
  hasPin: boolean;
  /** Including those not listed because they are empty. */
  subChannelCount: number;
  subChannels: SubChannel[];
}

export interface HistoryEntry {
  room: string;
  hasPin: boolean;
  pinned: boolean;
  lastJoinedAt: number;
}

/**
 * Landing server rooms are "region · hub · Lobby" and, so that the 24 bytes the mesh carries keep them apart,
 * "sub-channel · region · hub".
 */
function hubRoom(room: string): { server: string; sub: string } | null {
  const parts = room.split(HUB_SEPARATOR);
  if (parts.length !== 3) return null;
  const isHub = (region: string, hub: string) =>
    REGIONS.some((r) => r === region) && CATEGORIES.some((c) => c === hub);
  const [a, b, c] = parts;
  if (c === LOBBY && isHub(a, b)) return { server: `${a}${HUB_SEPARATOR}${b}`, sub: LOBBY };
  return isHub(b, c) ? { server: `${b}${HUB_SEPARATOR}${c}`, sub: a } : null;
}

/** What tells a server apart: five regions have a landing server of the same name. */
export const serverKeyOf = (s: Pick<VoiceServer, 'name' | 'region' | 'isLandingHub'>) =>
  s.isLandingHub ? `${s.region}${HUB_SEPARATOR}${s.name}` : s.name;
export const serverNameOf = (room: string) => hubRoom(room)?.server ?? room.split(SEPARATOR)[0];
export const subNameOf = (room: string) =>
  hubRoom(room)?.sub ?? (room.split(SEPARATOR).slice(1).join(SEPARATOR) || MAIN);
export const roomLabel = (room: string) =>
  isLocalChannel(room) ? `${room} (Local)` : `${serverNameOf(room)} › ${subNameOf(room)}`;

const sameRoom = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** Timestamps are left out on purpose: they change on every poll and would re-render the screen. */
export function parseServers(raw: unknown): VoiceServer[] {
  if (!Array.isArray(raw)) return [];
  // A tree cached from an older server may still hold Alpha and Bravo.
  return raw.filter((s) => !isLocalChannel(String(s?.name ?? ''))).map((s): VoiceServer => ({
    id: String(s?.id ?? ''),
    name: String(s?.name ?? ''),
    region: REGIONS.find((r) => r === s?.region) ?? 'AU/NZ',
    isLandingHub: Boolean(s?.isLandingHub),
    category: CATEGORIES.find((c) => c === s?.category) ?? 'Public',
    visibility: s?.visibility === 'unlisted' ? 'unlisted' : 'public',
    hasPin: Boolean(s?.hasPin),
    subChannelCount: Number(s?.subChannelCount ?? s?.subChannels?.length ?? 0),
    subChannels: (Array.isArray(s?.subChannels) ? s.subChannels : []).map((c: Partial<SubChannel>): SubChannel => ({
      id: String(c.id ?? ''),
      name: String(c.name ?? ''),
      roomKey: String(c.roomKey ?? ''),
      activeCount: Number(c.activeCount ?? 0),
    })),
  }));
}

async function call(authToken: string, path: string, body?: object): Promise<VoiceServer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  let res: Response;
  let data: { server?: unknown; error?: string };
  try {
    res = await fetch(`${API_BASE_URL}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${authToken}` },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    });
    data = await res.json();
  } catch {
    throw new Error('No connection to the server.');
  } finally {
    clearTimeout(timer);
  }
  if (!res.ok || !data.server) throw new Error(data.error || 'The server refused the request.');
  return parseServers([data.server])[0];
}

export const lookupServer = (authToken: string, name: string) =>
  call(authToken, `/servers/lookup?q=${encodeURIComponent(name.trim())}`);

export const createServer = (
  authToken: string,
  input: { name: string; region: Region; category: Category; visibility: Visibility; pin: string },
) => call(authToken, '/servers', {
  ...input,
  region: input.region || 'AU/NZ',
  category: input.category || 'Public',
});

export const createSubChannel = (authToken: string, serverId: string, name: string, pin: string) =>
  call(authToken, `/servers/${encodeURIComponent(serverId)}/subchannels`, { name, pin });

// ───────────── Local memory ─────────────

const historyKey = (user: string) => `proxchat_server_history_v1:${user.toLowerCase()}`;
const PINS_KEY = 'proxchat_server_pins_v1';
/** SecureStore values should stay under about 2 KB. */
const MAX_PINS = 30;

export const keepEntry = (e: HistoryEntry, now = Date.now()) => e.pinned || now - e.lastJoinedAt < RECENT_MS;

export async function loadHistory(user: string): Promise<HistoryEntry[]> {
  try {
    const raw = await AsyncStorage.getItem(historyKey(user));
    return raw ? (JSON.parse(raw) as HistoryEntry[]).filter((e) => keepEntry(e)) : [];
  } catch {
    return [];
  }
}

export const saveHistory = (user: string, entries: HistoryEntry[]) =>
  AsyncStorage.setItem(historyKey(user), JSON.stringify(entries)).catch(() => {});

export function withJoin(entries: HistoryEntry[], room: string, hasPin: boolean): HistoryEntry[] {
  const old = entries.find((e) => sameRoom(e.room, room));
  const next = { room, hasPin, pinned: old?.pinned ?? false, lastJoinedAt: Date.now() };
  return [next, ...entries.filter((e) => e !== old && keepEntry(e))];
}

export function withPinToggled(entries: HistoryEntry[], room: string, hasPin: boolean): HistoryEntry[] {
  const old = entries.find((e) => sameRoom(e.room, room));
  if (!old) return [...entries, { room, hasPin, pinned: true, lastJoinedAt: 0 }];
  // Unpinning something not joined in the last 72 h removes it.
  return entries.map((e) => (e === old ? { ...e, pinned: !e.pinned } : e)).filter((e) => keepEntry(e));
}

/** "user|server" (lower-cased) -> PIN, oldest first. */
export type PinCache = Record<string, string>;

export const pinCacheKey = (user: string, room: string) => `${user}|${serverNameOf(room)}`.toLowerCase();

export async function loadPins(): Promise<PinCache> {
  try {
    return JSON.parse((await SecureStore.getItemAsync(PINS_KEY)) ?? '{}');
  } catch {
    return {};
  }
}

export function savePins(pins: PinCache) {
  const kept = Object.fromEntries(Object.entries(pins).slice(-MAX_PINS));
  return SecureStore.setItemAsync(PINS_KEY, JSON.stringify(kept)).catch(() => {});
}
