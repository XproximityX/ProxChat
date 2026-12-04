import type { MeshPeer } from '../mesh/MeshRelayManager';
import { callsignOf, sameNode, utf8Length } from './identity';

/** Names and channels travel in a 24-byte UTF-8 field on the mesh, so longer ones arrive cut off. */
const WIRE_MAX_BYTES = 24;

const norm = (s: string) => s.trim().toLowerCase();


/** Does the wire field `raw` (whose comparable part is `value`) stand for `full`? */
export const matchesWire = (raw: string, value: string, full: string) =>
  norm(value) === norm(full) ||
  (utf8Length(raw) >= WIRE_MAX_BYTES && norm(full).startsWith(norm(value.replace(/�+$/, ''))));

/** A WAN proxy joins LiveKit as `proxy-<user>` on behalf of a user who has no WAN: show the user, without suffix. */
export const displayIdentity = (identity: string) => callsignOf(identity.replace(/^proxy-/i, ''));

/** Case-insensitive union; the first spelling seen wins. */
export function mergeNames(...sources: (readonly string[])[]): string[] {
  const out = new Map<string, string>();
  for (const list of sources) {
    for (const raw of list) {
      const key = norm(raw);
      if (key && !out.has(key)) out.set(key, raw.trim());
    }
  }
  return Array.from(out.values());
}

/** Everyone known to be in `channel`: LiveKit (incl. self) + server /rooms + mesh peers tuned to it. */
export function mergeParticipants(
  channel: string,
  liveKit: readonly string[],
  server: readonly string[],
  peers: readonly MeshPeer[],
): string[] {
  const known = mergeNames(liveKit, server);
  const extra: string[] = [];
  for (const peer of peers) {
    if (!peer.channel || !matchesWire(peer.channel, peer.channel, channel)) continue;
    const bare = peer.name.replace(/^(GW|P2P):/, '');
    if (!known.some((k) => sameNode(bare, k))) extra.push(callsignOf(bare));
  }
  return mergeNames(known, extra);
}
