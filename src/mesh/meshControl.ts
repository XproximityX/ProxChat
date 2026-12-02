/**
 * Framing for type-0x03 mesh control messages. An iPhone link carries ~182 bytes per packet and the mesh header
 * takes up to 58 of them, so longer messages travel as `~id|index|count|part` pieces.
 */
const MAX_BODY = 120;
const PART_SIZE = MAX_BODY - 12;
const MAX_PARTS = 9;
const REASSEMBLY_MS = 15000;

export type ControlMessage = { type: string } & Record<string, unknown>;

export function encodeControl(msg: ControlMessage): string[] {
  // ASCII only, so string length equals byte length and no character can be split between parts.
  const json = JSON.stringify(msg).replace(
    /[\u007f-￿]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
  if (json.length <= MAX_BODY) return [json];
  const count = Math.ceil(json.length / PART_SIZE);
  if (count > MAX_PARTS) return [];
  const id = Math.random().toString(36).slice(2, 7).padEnd(5, '0');
  return Array.from(
    { length: count },
    (_, i) => `~${id}|${i}|${count}|${json.slice(i * PART_SIZE, (i + 1) * PART_SIZE)}`,
  );
}

export class ControlDecoder {
  private pending = new Map<string, { parts: string[]; at: number }>();

  /** Returns the message once it is complete, otherwise null. */
  push(sender: string, body: string, now = Date.now()): ControlMessage | null {
    let json = body;
    if (body.startsWith('~')) {
      const m = /^~(\w{5})\|(\d)\|(\d)\|([\s\S]*)$/.exec(body);
      if (!m) return null;
      const index = Number(m[2]);
      const count = Number(m[3]);
      if (index >= count) return null;
      for (const [key, entry] of this.pending) if (now - entry.at > REASSEMBLY_MS) this.pending.delete(key);
      const key = `${sender}|${m[1]}|${count}`;
      const entry = this.pending.get(key) ?? { parts: [], at: now };
      entry.parts[index] = m[4];
      this.pending.set(key, entry);
      if (Object.keys(entry.parts).length < count) return null;
      this.pending.delete(key);
      json = entry.parts.join('');
    }
    try {
      const msg = JSON.parse(json);
      return msg && typeof msg.type === 'string' ? msg : null;
    } catch {
      return null;
    }
  }
}
