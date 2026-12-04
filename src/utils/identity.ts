/**
 * Several devices may use one account at once, so on air each is `callsign:xxxx` (LiveKit identity and BLE sender
 * name). People only ever see the callsign. Callsigns cannot contain ':'.
 */
import { sha256Hex } from '../services/pinHash';

/** The mesh sender field holds 24 bytes, "P2P:" included: a long callsign is cut so that the suffix survives. */
const MAX_CALLSIGN_BYTES = 15;

export const utf8Length = (s: string) => {
  let n = 0;
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    n += c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
  }
  return n;
};

/** Must match deviceTag in Server src/accounts.ts. Hashed: the first characters of a device id are nearly alike. */
export const deviceTag = (deviceId: string) => sha256Hex(deviceId).slice(0, 4);

export function splitNode(id: string): { base: string; tag: string } {
  const m = /^([\s\S]*):([0-9a-f]{4})$/i.exec(id);
  return m ? { base: m[1], tag: m[2].toLowerCase() } : { base: id, tag: '' };
}

export const callsignOf = (id: string) => splitNode(id).base;

/** The name a device uses on the mesh (without the GW:/P2P: role). */
export function nodeId(callsign: string, tag?: string): string {
  if (!tag || !callsign) return callsign;
  const chars = Array.from(callsign);
  while (utf8Length(chars.join('')) > MAX_CALLSIGN_BYTES) chars.pop();
  return `${chars.join('')}:${tag}`;
}

/** The mesh name of the device behind a LiveKit identity. */
export const wireIdentity = (identity: string) => {
  const { base, tag } = splitNode(identity);
  return nodeId(base, tag);
};

/**
 * Does `wire` (a mesh name without its role, possibly cut off) stand for `full`? Two different device suffixes are
 * two devices; a name without a suffix matches every device of that callsign.
 */
export function sameNode(wire: string, full: string): boolean {
  const a = splitNode(wire.trim());
  const b = splitNode(full.trim());
  if (a.tag && b.tag && a.tag !== b.tag) return false;
  const x = a.base.toLowerCase();
  const y = b.base.toLowerCase();
  if (x === y) return true;
  const cutOff = utf8Length(wire) >= (a.tag ? 18 : 20);
  return cutOff && y.startsWith(x.replace(/�+$/, ''));
}
