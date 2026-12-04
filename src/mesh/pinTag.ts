/**
 * BLE channel PIN tag. Voice of a PIN-protected channel travels as packet type 0x04: the 0x02 layout plus this
 * 32-bit tag after the channel name. Receivers play (and gateways bridge to WAN) only frames whose tag equals their
 * own tag for that channel, so a phone with no PIN or a wrong PIN hears nothing from the channel. Unpinned channels
 * keep sending plain 0x02, byte for byte as before, and older builds ignore 0x04 instead of playing it.
 *
 * This keeps honest clients apart; it is not encryption. A 4-digit PIN can be recovered from a captured tag.
 */

/** 32-bit FNV-1a over the UTF-8 bytes of "<channel, trimmed and lower-cased>:<pin, trimmed>". 0 = no PIN. */
export function pinTag(channel: string, pin: string): number {
  const p = pin.trim();
  if (!p) return 0;
  const h = fnv1a(`${channel.trim().toLowerCase()}:${p}`);
  return h === 0 ? 1 : h;
}

/** 4-byte account hash carried in presence announcements, as 8 hex digits. */
export const accountTag = (accountId: string) => fnv1a(accountId.trim().toUpperCase()).toString(16).padStart(8, '0');

function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (const b of utf8(text)) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h;
}

/** "channel|tag" entries (8 hex digits) for MeshNearbyModule.setMeshPins; channels without a PIN are left out. */
export function pinEntries(pins: Iterable<readonly [string, string]>): string[] {
  const out = new Map<string, string>();
  for (const [channel, pin] of pins) {
    const tag = pinTag(channel, pin);
    if (tag) out.set(channel.trim().toLowerCase(), `${channel.trim()}|${tag.toString(16).padStart(8, '0')}`);
  }
  return Array.from(out.values()).sort();
}

function utf8(s: string): number[] {
  const out: number[] = [];
  for (const ch of s) {
    const c = ch.codePointAt(0) ?? 0;
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
  }
  return out;
}
