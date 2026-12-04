import type { Room } from 'livekit-client';
import { FREE_CHANNELS, LOCAL_TOKENS, Tier, isFreeChannel } from '../types/session';
import { callsignOf, sameNode } from '../utils/identity';
import { matchesWire } from '../utils/participants';
import type { ControlMessage } from './meshControl';
import type { RevocationAck, RevocationList } from '../services/revocation';
import type { MeshPeer } from './MeshRelayManager';
import { pinEntries, pinTag } from './pinTag';

/**
 * Carries mesh voice between BLE and LiveKit. Voice packets cross LiveKit as data, not as audio tracks, and keep
 * their original packet id, so the native duplicate cache drops a frame that arrives over both transports.
 *
 *  - A pro gateway bridges each of its own LiveKit channels that has BLE-only neighbours.
 *  - A device with WAN can also carry ONE pro user's channel it is not in itself (Option A): a separate LiveKit
 *    connection that subscribes to no audio and publishes none, so nothing can reach this phone's speaker or mic.
 */
const TOPIC_WANT = 'mesh-want'; // "send me your voice as packets"
const TOPIC_DOWN = 'mesh-dl'; // a talker's own voice, sent to those who asked
const TOPIC_UP = 'mesh-ul'; // voice of a BLE-only device, sent to the whole room

const STATUS_MS = 6000;
const PEER_TTL_MS = 20000;
const WANT_MS = 4000;
const WANT_TTL_MS = 10000;
const ASK_RETRY_MS = 3000;
const ASK_TRIES = 4;
const PING_MS = 12000;
const PROXY_SILENCE_MS = 40000;
const AVOID_MS = 60000;
/** A carrier that did not answer may only have missed our packets, and is often the only one in range. */
const AVOID_SILENT_MS = 15000;
const AUTH_RETRY_MS = 5000;
const MAX_PROXIES = 3;
const MAX_VOICE_PAYLOAD = 1200;
const PROXY_PREFIX = 'proxy-';
/** The revocation list and our receipts are repeated this seldom. */
const GOSSIP_MS = 30000;
/** WAN is back but our own room is not connected yet: stay on the proxy and ask for the connection again this often. */
const HANDOFF_RETRY_MS = 10000;

/** ask: find a carrier. keep: WAN is back, hold the working proxy until our own room is connected (make-before-break). */
type ProxyNeed = 'none' | 'ask' | 'keep';

export interface BridgeConfig {
  /** This device's mesh name, `callsign:xxxx`. */
  username: string;
  tier: Tier | null;
  authToken: string;
  channels: string[];
  activeChannel: string;
  /** Channels whose mic is open. */
  micChannels: string[];
  reachable: boolean;
  meshOn: boolean;
  isGateway: boolean;
  peers: readonly MeshPeer[];
  /** False once a free account has used its WAN minutes for today. */
  wanLeft: boolean;
  /** PIN typed for each channel we are in ('' = none); its tag gates BLE voice of that channel. */
  pins: Record<string, string>;
  /** Channels we are in whose PIN is verified: a pro advertises the custom ones to nearby devices. */
  advertise: string[];
  /** Our account in presence announcements: 4-byte hash of its ID, when this phone signed in and the device limit. */
  account?: { tag: string; issuedAt: number; maxDevices: number } | null;
}

/** A pro channel heard over BLE. `tags` holds its PIN tag(s); 0 = no PIN. The PIN itself is never sent. */
export interface NearbyChannel {
  name: string;
  tags: number[];
}

export interface BridgeState {
  /** A pro gateway is bridging WAN audio on our channel. */
  proBridgeHere: boolean;
  /** User whose phone carries our channel, when we are a pro user without WAN. */
  carrier: string | null;
  /** Pro users whose channel this phone carries. */
  carrying: string[];
  nearby: NearbyChannel[];
}

export interface ProxyHandlers {
  onData: (payload: Uint8Array, topic?: string) => void;
  onClosed: () => void;
}

export class ProxyError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export interface BridgeDeps {
  native: {
    setWanBridge(local: boolean, mesh: string[], muteWan: boolean, noWan: boolean, flood: boolean): void;
    injectWanVoice(data: string, channel: string, play: boolean, flood: boolean): void;
    /** "channel|tag" for every PIN-protected channel we send, play, bridge or carry. */
    setMeshPins(entries: string[]): void;
  };
  /** Connect our own LiveKit room for this channel now (WAN came back while a proxy carries us). */
  connectDirect?(channel: string): void;
  send(msg: ControlMessage): void;
  getRoom(channel: string): Room | undefined;
  getPin(channel: string): string;
  /** Rejects with ProxyError when the server refuses. */
  openProxy(token: string, channel: string, pin: string, on: ProxyHandlers): Promise<{ room: Room; username: string }>;
  /** We need a WAN proxy but hold no session the server accepts. */
  onProxyAuthNeeded(): void;
  onMeshSpeaker(channel: string, username: string): void;
  /** Offline, more devices of our account are nearby than it allows and ours signed in first: give up Pro. */
  onDuplicateAccount?(): void;
  onState(state: BridgeState): void;
  /** The signed revocation list this phone gossips, and the receipts for it. */
  revocations?: {
    version(): number;
    list(): RevocationList | null;
    /** Unverified: the receiver checks the signature. */
    receive(list: RevocationList): void;
    pendingAcks(): RevocationAck[];
    relayAck(ack: RevocationAck): void;
  };
  log(msg: string): void;
}

interface PeerStatus {
  name: string;
  tier: Tier;
  wan: boolean;
  needsWanProxy: boolean;
  activeChannel: string;
  /** Free channels this peer bridges to WAN. */
  bridges: string[];
  at: number;
}

interface Proxy {
  t2: string;
  channel: string;
  /** PIN the server accepted for this channel: frames we bridge for it carry its tag. */
  pin: string;
  reqId: string;
  room: Room | null;
  since: number;
}

interface ProxyRequest {
  id: string;
  carrier: string;
  channel: string;
  on: boolean;
  sentAt: number;
  tries: number;
  heardAt: number;
}

const norm = (s: string) => s.trim().toLowerCase();
const bare = (sender: string) => sender.replace(/^(GW|P2P):/, '');
const sameName = (wire: string, full: string) => matchesWire(wire, wire, full);
const isLive = (room: Room | null | undefined): room is Room => room?.state === 'connected';

const toBytes = (ascii: string) => {
  const out = new Uint8Array(ascii.length);
  for (let i = 0; i < ascii.length; i++) out[i] = ascii.charCodeAt(i);
  return out;
};
const toText = (bytes: Uint8Array) => {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
};

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
/** Sender (ASCII names) of the first voice packet in a base64 tap batch: [len] + 8 header bytes + [sLen] + sender. */
const talkerOf = (data: string): string => {
  const bytes: number[] = [];
  for (let i = 0; i + 3 < data.length && bytes.length < 34; i += 4) {
    const [a, b, c, d] = [0, 1, 2, 3].map((k) => Math.max(0, B64.indexOf(data[i + k])));
    bytes.push((a << 2) | (b >> 4), ((b & 15) << 4) | (c >> 2), ((c & 3) << 6) | d);
  }
  return bare(String.fromCharCode(...bytes.slice(10, 10 + Math.min(24, bytes[9] ?? 0))));
};

export class WanBridge {
  private cfg: BridgeConfig = {
    username: '', tier: null, authToken: '', channels: [], activeChannel: '', micChannels: [],
    reachable: false, meshOn: false, isGateway: false, peers: [], wanLeft: true, pins: {}, advertise: [],
  };
  /** Set while WAN is back and we wait for our own room before letting the proxy go. */
  private handoff: { since: number; askedAt: number } | null = null;
  private pinsSig = '';
  private statuses = new Map<string, PeerStatus>();
  /** Other Pro devices of our own account heard over BLE. */
  private siblings = new Map<string, { issuedAt: number; maxDevices: number; at: number }>();
  /** CHAN beacons heard, one per channel and tag. */
  private beacons = new Map<string, { name: string; tag: number; at: number }>();
  private beaconSent = new Map<string, number>();
  private wanters = new Map<string, Map<string, number>>();
  private wantSent = new Map<string, number>();
  private listSentAt = 0;
  private acksSentAt = 0;
  private proxies = new Map<string, Proxy>();
  private request: ProxyRequest | null = null;
  private avoid = new Map<string, number>();
  private askBlockedUntil = 0;
  private statusSent = '';
  private statusAt = 0;
  private nativeSig = '';
  private stateSig = '';

  constructor(private readonly deps: BridgeDeps, private readonly now: () => number = Date.now) {}

  configure(cfg: BridgeConfig) {
    const tokenChanged = cfg.authToken !== this.cfg.authToken;
    this.cfg = cfg;
    if (tokenChanged) this.askBlockedUntil = 0;
    this.pushPins(); // at once: the first frames after joining a PIN channel must already carry its tag
  }

  dispose() {
    this.cfg = { ...this.cfg, tier: null };
    this.tick();
  }

  /** Other free devices tuned to `channel`, as heard over BLE. */
  freeDevicesOn(channel: string): string[] {
    const now = this.now();
    return Array.from(this.statuses.values())
      .filter((s) => s.tier === 'free' && now - s.at < PEER_TTL_MS && sameName(s.activeChannel, channel))
      .map((s) => s.name);
  }

  tick() {
    const now = this.now();
    const c = this.cfg;
    for (const [key, s] of this.statuses) if (now - s.at >= PEER_TTL_MS) this.statuses.delete(key);
    for (const [key, b] of this.beacons) if (now - b.at >= PEER_TTL_MS) this.beacons.delete(key);
    for (const list of this.wanters.values()) for (const [id, until] of list) if (now >= until) list.delete(id);

    if (!c.tier || !c.meshOn) {
      this.statuses.clear();
      this.siblings.clear();
      this.beacons.clear();
      this.beaconSent.clear();
      this.request = null;
      this.handoff = null;
      for (const key of Array.from(this.proxies.keys())) this.closeProxy(key, 'mesh off', false);
      this.pushPins();
      this.pushNative(false, [], false, false, false);
      this.pushState({ proBridgeHere: false, carrier: null, carrying: [], nearby: [] });
      return;
    }

    const bridged = this.bridgedChannels();
    const need = this.proxyNeed();
    this.sendStatus(now, need, bridged);
    this.sendBeacons(now);
    this.sendAcks(now);
    this.manageRequest(now, need);
    this.checkProxies(now);
    this.pushPins();

    for (const name of bridged) this.sendWant(now, name, this.deps.getRoom(name));
    for (const p of this.proxies.values()) this.sendWant(now, `${PROXY_PREFIX}${p.t2}`, p.room);

    // A relay never touches WAN; a free account stops when its daily minutes are gone.
    const muteWan = c.tier === 'relay' || (c.tier === 'free' && !c.wanLeft);
    this.pushNative(
      c.micChannels.some((name) => this.wantersOf(name).length > 0 && isLive(this.deps.getRoom(name))),
      [...bridged, ...Array.from(this.proxies.values()).filter((p) => p.room).map((p) => p.channel)],
      muteWan,
      muteWan || isLive(this.deps.getRoom(c.activeChannel)),
      this.request?.on === true,
    );
    this.pushState({
      proBridgeHere:
        c.activeChannel !== '' &&
        Array.from(this.statuses.values()).some(
          (s) => s.tier === 'pro' && s.bridges.some((b) => norm(b) === norm(c.activeChannel)),
        ),
      carrier: this.request?.on ? callsignOf(this.request.carrier) : null,
      carrying: Array.from(this.proxies.values()).filter((p) => p.room).map((p) => callsignOf(p.t2)),
      nearby: this.nearbyChannels(),
    });
  }

  private nearbyChannels(): NearbyChannel[] {
    const out = new Map<string, NearbyChannel>();
    for (const b of this.beacons.values()) {
      const entry = out.get(norm(b.name)) ?? { name: b.name, tags: [] };
      entry.tags.push(b.tag);
      out.set(norm(b.name), entry);
    }
    // Stable order, so an unchanged neighbourhood does not re-render the screen.
    for (const entry of out.values()) entry.tags.sort((a, b) => a - b);
    return Array.from(out.values()).sort((a, b) => (norm(a.name) < norm(b.name) ? -1 : 1));
  }

  private sendBeacons(now: number) {
    const c = this.cfg;
    if (c.tier !== 'pro') return;
    for (const name of c.advertise) {
      if (isFreeChannel(name)) continue;
      const tag = pinTag(name, this.deps.getPin(name));
      const key = `${norm(name)}|${tag}`;
      if (now - (this.beaconSent.get(key) ?? 0) < STATUS_MS) continue;
      this.beaconSent.set(key, now);
      this.deps.send({ type: 'CHAN', n: name, t: tag });
    }
  }

  /** Our own revocation receipts, for any neighbour with internet to pass on. */
  private sendAcks(now: number) {
    const acks = this.deps.revocations?.pendingAcks() ?? [];
    if (acks.length === 0 || now - this.acksSentAt < GOSSIP_MS) return;
    this.acksSentAt = now;
    for (const a of acks) this.deps.send({ type: 'REV_ACK', h: a.accountHash, d: a.deviceId, t: a.ackedAt });
  }

  /** A neighbour announced an older revocation list than ours: send ours. */
  private offerList(theirs: number) {
    const list = this.deps.revocations?.list();
    const now = this.now();
    if (!list || !(theirs < list.version) || now - this.listSentAt < GOSSIP_MS) return;
    this.listSentAt = now;
    // The hashes travel joined, so that about 100 of them fit the parts of one control message.
    this.deps.send({ type: 'CRL', v: list.version, h: list.revokedHashes.join(''), s: list.signature });
  }

  // ───────────── Mesh control messages ─────────────

  onControl(msg: ControlMessage, sender: string) {
    const c = this.cfg;
    if (!c.tier || !sender) return;
    if (msg.type === 'STATUS' && typeof msg.rv === 'number') this.offerList(msg.rv);
    // Another device of our account is an ordinary neighbour, and also counts against the device limit.
    if (msg.type === 'STATUS' && this.checkDuplicate(msg, sender)) return;
    switch (msg.type) {
      case 'STATUS': {
        const name = bare(sender);
        const br = String(msg.br ?? '');
        if (!this.statuses.has(norm(name))) this.avoid.delete(norm(name)); // back in range: worth another try
        this.statuses.set(norm(name), {
          name,
          tier: msg.tier === 'free' || msg.tier === 'pro' ? msg.tier : 'relay',
          wan: msg.wan === true,
          needsWanProxy: msg.needsWanProxy === true,
          activeChannel: String(msg.activeChannel ?? ''),
          bridges: FREE_CHANNELS.filter((f) => br.includes(f[0])),
          at: this.now(),
        });
        break;
      }
      case 'CHAN': {
        const name = String(msg.n ?? '').trim();
        const tag = Number(msg.t);
        if (!name || isFreeChannel(name) || !Number.isInteger(tag) || tag < 0 || tag > 0xffffffff) break;
        this.beacons.set(`${norm(name)}|${tag}`, { name, tag, at: this.now() });
        break;
      }
      case 'CRL':
        this.deps.revocations?.receive({
          version: Number(msg.v),
          revokedHashes: String(msg.h ?? '').match(/.{8}/g) ?? [],
          signature: String(msg.s ?? ''),
        });
        break;
      case 'REV_ACK': {
        const accountHash = String(msg.h ?? '');
        const deviceId = String(msg.d ?? '');
        const ackedAt = Number(msg.t);
        if (/^[0-9a-f]{8}$/.test(accountHash) && /^[a-zA-Z0-9_-]{8,40}$/.test(deviceId) && Number.isFinite(ackedAt)) {
          this.deps.revocations?.relayAck({ accountHash, deviceId, ackedAt });
        }
        break;
      }
      case 'PROXY_WAN_REQ':
        if (this.isForMe(msg)) this.serve(msg, sender);
        break;
      case 'PROXY_WAN_PING':
        if (this.isForMe(msg)) {
          const p = this.proxies.get(norm(bare(sender)));
          this.reply(msg.reqId, p?.reqId === msg.reqId && isLive(p?.room) ? null : new ProxyError(0, 'Proxy gone'));
        }
        break;
      case 'PROXY_WAN_RES':
        this.onProxyReply(msg);
        break;
      case 'PROXY_WAN_END': {
        if (this.request?.id === msg.reqId) this.request = null;
        const key = norm(bare(sender));
        if (this.proxies.get(key)?.reqId === msg.reqId) this.closeProxy(key, 'released', false);
        break;
      }
    }
  }

  /** Applies the device limit; true if the STATUS carries our own mesh name. */
  private checkDuplicate(msg: ControlMessage, sender: string): boolean {
    const c = this.cfg;
    const mine = c.account;
    const who = norm(bare(sender));
    if (mine && msg.a === mine.tag) {
      const now = this.now();
      if (msg.tier === 'pro') {
        this.siblings.set(who, { issuedAt: Number(msg.i) || 0, maxDevices: Number(msg.m) || 0, at: now });
      } else {
        this.siblings.delete(who);
      }
      for (const [key, s] of this.siblings) if (now - s.at >= PEER_TTL_MS) this.siblings.delete(key);
      // Online, the server decides which devices stay.
      if (!c.reachable && c.tier === 'pro') {
        const others = Array.from(this.siblings.values());
        // The latest sign-in knows the current plan.
        const latest = others.reduce((a, b) => (b.issuedAt > a.issuedAt && b.maxDevices > 0 ? b : a), { ...mine, at: now });
        const excess = others.length + 1 - Math.min(8, Math.max(1, latest.maxDevices || 1));
        if (others.filter((s) => s.issuedAt < mine.issuedAt).length < excess) this.deps.onDuplicateAccount?.();
      }
    }
    return who === norm(c.username);
  }

  private isForMe(msg: ControlMessage) {
    const to = String(msg.to ?? '');
    return to !== '' && sameNode(to, this.cfg.username);
  }

  private sendStatus(now: number, need: ProxyNeed, bridged: string[]) {
    const c = this.cfg;
    const status: ControlMessage = {
      type: 'STATUS',
      tier: c.tier,
      // While a proxy still carries us we do not offer to carry others, and a carrier (also an older build, which
      // drops a proxy whose user reports WAN) keeps carrying us until our own room is connected.
      wan: c.reachable && c.tier !== 'relay' && need !== 'keep',
      needsWanProxy: need !== 'none',
      activeChannel: c.activeChannel,
      br: bridged.filter(isFreeChannel).map((b) => b[0].toUpperCase()).join(''),
      ...(this.deps.revocations ? { rv: this.deps.revocations.version() } : {}),
      ...(c.account ? { a: c.account.tag, i: c.account.issuedAt, m: c.account.maxDevices } : {}),
    };
    const sig = JSON.stringify(status);
    if (sig === this.statusSent && now - this.statusAt < STATUS_MS) return;
    this.statusSent = sig;
    this.statusAt = now;
    this.deps.send(status);
  }

  // ───────────── Voice ─────────────

  /** Voice frames tapped in the native module: our own mic ("local") or a BLE neighbour ("mesh"). */
  onTap(evt: { kind: string; channel: string; sender: string; data: string }) {
    if (evt.kind === 'local') {
      for (const name of this.cfg.micChannels) {
        const to = this.wantersOf(name);
        if (to.length > 0) this.publish(this.deps.getRoom(name), TOPIC_DOWN, evt.data, false, to);
      }
      return;
    }
    for (const name of this.bridgedChannels()) {
      if (sameName(evt.channel, name)) this.publish(this.deps.getRoom(name), TOPIC_UP, evt.data, false);
    }
    // Anyone on a carried channel goes out once: through their own proxy if they have one, else through any.
    const carriers = Array.from(this.proxies.values()).filter((p) => isLive(p.room) && sameName(evt.channel, p.channel));
    const via = carriers.find((p) => sameNode(bare(evt.sender), p.t2)) ?? carriers[0];
    if (via) this.publish(via.room, TOPIC_UP, evt.data, false);
  }

  /** Data packets from one of our own LiveKit channels. */
  onRoomData(channel: string, payload: Uint8Array, topic?: string, identity?: string) {
    if (topic === TOPIC_WANT && identity) {
      const list = this.wanters.get(norm(channel)) ?? new Map<string, number>();
      list.set(identity, this.now() + WANT_TTL_MS);
      this.wanters.set(norm(channel), list);
      return;
    }
    if ((topic !== TOPIC_DOWN && topic !== TOPIC_UP) || payload.length > MAX_VOICE_PAYLOAD) return;
    // TOPIC_DOWN talkers are already audible through their LiveKit track: relay them, never play them.
    const flood = this.bridgedChannels().some((b) => norm(b) === norm(channel));
    const data = toText(payload);
    this.deps.native.injectWanVoice(data, channel, topic === TOPIC_UP, flood);
    if (topic === TOPIC_UP && identity && norm(identity).startsWith(PROXY_PREFIX)) {
      // A proxy also carries its owner's neighbours on the same channel.
      const owner = identity.slice(PROXY_PREFIX.length);
      const talker = talkerOf(data);
      this.deps.onMeshSpeaker(channel, !talker || sameNode(talker, owner) ? owner : talker);
    }
  }

  private wantersOf(channel: string): string[] {
    return Array.from(this.wanters.get(norm(channel))?.keys() ?? []);
  }

  private bridgedChannels(): string[] {
    const c = this.cfg;
    if (c.tier !== 'pro' || !c.isGateway || !c.meshOn) return [];
    return c.channels.filter(
      (name) =>
        isLive(this.deps.getRoom(name)) &&
        c.peers.some((p) => p.role !== 'gateway' && Boolean(p.channel) && sameName(p.channel ?? '', name)),
    );
  }

  private sendWant(now: number, key: string, room: Room | null | undefined) {
    if (!isLive(room) || now - (this.wantSent.get(key) ?? 0) < WANT_MS) return;
    this.wantSent.set(key, now);
    this.publish(room, TOPIC_WANT, '1', true);
  }

  private publish(room: Room | null | undefined, topic: string, text: string, reliable: boolean, to?: string[]) {
    if (!isLive(room)) return;
    room.localParticipant
      .publishData(toBytes(text), { reliable, topic, ...(to ? { destinationIdentities: to } : {}) })
      .catch(() => {});
  }

  // ───────────── Pro user without WAN: find a carrier ─────────────

  private proxyNeed(): ProxyNeed {
    const c = this.cfg;
    if (c.tier !== 'pro' || !c.activeChannel || isFreeChannel(c.activeChannel)) return 'none';
    // The proxy goes only once our own room is connected (rooms are only listed after RoomEvent Connected).
    if (isLive(this.deps.getRoom(c.activeChannel))) return 'none';
    if (c.reachable || c.isGateway) {
      // Make-before-break: WAN is back, but until the room connects the proxy is our only path. Tearing it down
      // here left a gap of up to one recovery interval plus the token fetch and connect.
      const r = this.request;
      return r?.on && r.channel === c.activeChannel ? 'keep' : 'none';
    }
    // A gateway on the same channel already bridges us.
    const bridged = c.peers.some((p) => p.role === 'gateway' && Boolean(p.channel) && sameName(p.channel ?? '', c.activeChannel));
    return bridged ? 'none' : 'ask';
  }

  /** Keeps a carried request alive: ping the carrier, give up if it went silent or lost WAN. */
  private keepAlive(cur: ProxyRequest, now: number) {
    // Missing STATUS is not a reason to leave: a carrier with its screen off still answers our pings.
    if (now - cur.heardAt > PROXY_SILENCE_MS || this.statuses.get(norm(cur.carrier))?.wan === false) {
      this.giveUp(now, cur.carrier);
    } else if (now - cur.sentAt > PING_MS) {
      cur.sentAt = now;
      this.deps.send({ type: 'PROXY_WAN_PING', reqId: cur.id, to: cur.carrier });
    }
  }

  /** WAN is back while a proxy carries us: connect our own room, and if that stalls keep the proxy and retry. */
  private superviseHandoff(now: number, cur: ProxyRequest) {
    const channel = this.cfg.activeChannel;
    if (!this.handoff) {
      this.handoff = { since: now, askedAt: now };
      this.deps.log(`WAN back: connecting ${channel} directly, staying on ${cur.carrier} until it is up`);
      this.deps.connectDirect?.(channel);
    } else if (now - this.handoff.askedAt >= HANDOFF_RETRY_MS) {
      this.handoff.askedAt = now;
      const s = Math.round((now - this.handoff.since) / 1000);
      this.deps.log(`${channel} not connected after ${s}s: staying on ${cur.carrier}, trying again`);
      this.deps.connectDirect?.(channel);
    }
  }

  private manageRequest(now: number, need: ProxyNeed) {
    const c = this.cfg;
    const r = this.request;
    if (r && (need === 'none' || r.channel !== c.activeChannel)) {
      if (this.handoff && need === 'none') this.deps.log(`${c.activeChannel} connected directly: releasing ${r.carrier}`);
      this.deps.send({ type: 'PROXY_WAN_END', reqId: r.id, to: r.carrier });
      this.request = null;
    }
    if (need !== 'keep') this.handoff = null;
    if (need === 'keep') {
      const kept = this.request;
      if (kept) {
        this.keepAlive(kept, now);
        if (this.request) this.superviseHandoff(now, kept);
      }
      return;
    }
    if (need === 'none' || now < this.askBlockedUntil) return;

    const cur = this.request;
    if (cur) {
      if (cur.on) {
        this.keepAlive(cur, now);
      } else if (now - cur.sentAt > ASK_RETRY_MS) {
        if (cur.tries >= ASK_TRIES) this.giveUp(now, cur.carrier, AVOID_SILENT_MS);
        else this.ask(cur, now);
      }
      if (this.request) return;
    }

    // First of all, and without waiting for a STATUS: no carrier can use a placeholder token.
    if (LOCAL_TOKENS.includes(c.authToken)) {
      if (c.peers.length === 0 && this.statuses.size === 0) return; // nobody to hear the login
      this.askBlockedUntil = now + AUTH_RETRY_MS;
      this.deps.onProxyAuthNeeded();
      return;
    }
    const candidates = Array.from(this.statuses.values())
      .filter((s) => s.wan && s.tier !== 'relay' && now >= (this.avoid.get(norm(s.name)) ?? 0))
      .sort((a, b) => (a.tier === b.tier ? (a.name < b.name ? -1 : 1) : a.tier === 'free' ? -1 : 1));
    if (candidates.length === 0) return;
    const id = Math.random().toString(36).slice(2, 10);
    this.request = { id, carrier: candidates[0].name, channel: c.activeChannel, on: false, sentAt: 0, tries: 0, heardAt: now };
    this.ask(this.request, now);
  }

  private ask(r: ProxyRequest, now: number) {
    r.sentAt = now;
    r.tries++;
    this.deps.log(`Asking ${r.carrier} to carry ${r.channel} (try ${r.tries})`);
    this.deps.send({
      type: 'PROXY_WAN_REQ',
      reqId: r.id,
      to: r.carrier,
      t2AuthToken: this.cfg.authToken,
      channelName: r.channel,
      pin: this.deps.getPin(r.channel),
    });
  }

  private giveUp(now: number, carrier: string, avoidMs = AVOID_MS) {
    this.avoid.set(norm(carrier), now + avoidMs);
    this.request = null;
  }

  private onProxyReply(msg: ControlMessage) {
    const r = this.request;
    if (!r || r.id !== msg.reqId) return;
    const now = this.now();
    if (msg.ok === true) {
      if (!r.on) this.deps.log(`${r.carrier} carries ${r.channel}`);
      r.on = true;
      r.heardAt = now;
      return;
    }
    this.deps.log(`Proxy refused: ${String(msg.error ?? '')}`);
    this.request = null;
    if (msg.status === 401) {
      this.askBlockedUntil = now + 15000;
      this.deps.onProxyAuthNeeded();
    } else if (msg.status === 403 || msg.status === 404) {
      this.askBlockedUntil = now + AVOID_MS; // wrong PIN or no such channel: no other carrier can help
    } else {
      this.giveUp(now, r.carrier);
    }
  }

  // ───────────── Device with WAN: carry a pro user's channel ─────────────

  private reply(reqId: unknown, err: ProxyError | null) {
    this.deps.send(
      err
        ? { type: 'PROXY_WAN_RES', reqId, ok: false, status: err.status, error: err.message.slice(0, 60) }
        : { type: 'PROXY_WAN_RES', reqId, ok: true },
    );
  }

  private async serve(msg: ControlMessage, sender: string) {
    const c = this.cfg;
    const channel = String(msg.channelName ?? '');
    if (c.tier === 'relay' || !c.reachable || !c.meshOn || !channel || typeof msg.t2AuthToken !== 'string') return;
    const key = norm(bare(sender));
    const cur = this.proxies.get(key);
    if (cur && norm(cur.channel) === norm(channel)) {
      cur.reqId = String(msg.reqId); // a retry, or a new request for what we already carry
      if (cur.room) this.reply(msg.reqId, null);
      return;
    }
    if (cur) this.closeProxy(key, 'channel changed', false);
    if (this.proxies.size >= MAX_PROXIES) {
      this.reply(msg.reqId, new ProxyError(503, 'Busy'));
      return;
    }
    // We are in this channel ourselves under another PIN (or none): one tag per channel on this phone, so the
    // carried voice could not reach the mesh. Another carrier can help (409 is not a final refusal).
    const own = Object.entries(c.pins).find(([name]) => norm(name) === norm(channel));
    if (own && pinTag(channel, own[1]) !== pinTag(channel, String(msg.pin ?? ''))) {
      this.reply(msg.reqId, new ProxyError(409, 'In this channel with another PIN'));
      return;
    }

    const pin = String(msg.pin ?? '');
    const p: Proxy = { t2: bare(sender), channel, pin, reqId: String(msg.reqId), room: null, since: this.now() };
    this.proxies.set(key, p);
    let opened: Room | null = null;
    try {
      const { room, username } = await this.deps.openProxy(msg.t2AuthToken, channel, pin, {
        onData: (payload, topic) => {
          if (this.proxies.get(key) !== p || (topic !== TOPIC_DOWN && topic !== TOPIC_UP)) return;
          if (payload.length > MAX_VOICE_PAYLOAD) return;
          // Silent on this phone, unless it is in the channel itself: the native duplicate cache keeps only the
          // first copy of a packet, and that may be this one instead of the one from our own room.
          const member = topic === TOPIC_UP && this.cfg.channels.some((name) => norm(name) === norm(p.channel));
          this.deps.native.injectWanVoice(toText(payload), p.channel, member, true);
        },
        onClosed: () => {
          if (this.proxies.get(key) === p && p.room) this.closeProxy(key, 'LiveKit closed', true);
        },
      });
      opened = room;
      // The token must belong to whoever is asking: control messages are readable by the whole mesh.
      if (!sameNode(bare(sender), username)) throw new ProxyError(403, 'Token does not match sender');
      if (this.proxies.get(key) !== p) {
        room.disconnect().catch(() => {});
        return;
      }
      p.room = room;
      p.t2 = username;
      p.since = this.now();
      this.deps.log(`Carrying ${channel} for ${username}`);
      this.reply(p.reqId, null);
      this.tick();
    } catch (err) {
      opened?.disconnect().catch(() => {});
      if (this.proxies.get(key) !== p) return;
      this.proxies.delete(key);
      this.reply(p.reqId, err instanceof ProxyError ? err : new ProxyError(0, 'Carrier lost WAN'));
    }
  }

  private checkProxies(now: number) {
    for (const [key, p] of Array.from(this.proxies.entries())) {
      const s = this.statuses.get(key);
      if (!this.cfg.reachable) this.closeProxy(key, 'our WAN is gone', true);
      else if (!s) {
        // Native hellos continue while the other phone's screen is off and its STATUS timer sleeps.
        const near = this.cfg.peers.some(
          (n) => n.role !== 'gateway' && sameNode(bare(n.name), p.t2) && sameName(n.channel ?? '', p.channel),
        );
        if (!near && now - p.since > PEER_TTL_MS) this.closeProxy(key, 'out of BLE range', true);
      }
      // Ignore a status that predates the request, and never judge by the GW: name: a phone that just lost WAN
      // keeps it until its native role switch lands, which closed and reopened the proxy every second.
      else if (s.at <= p.since) continue;
      else if (s.wan) this.closeProxy(key, 'has its own WAN', true);
      else if (!s.needsWanProxy || !sameName(s.activeChannel, p.channel)) this.closeProxy(key, 'no longer needed', true);
    }
  }

  private closeProxy(key: string, why: string, notify: boolean) {
    const p = this.proxies.get(key);
    if (!p) return;
    this.proxies.delete(key);
    this.wantSent.delete(`${PROXY_PREFIX}${p.t2}`);
    this.deps.log(`Stopped carrying ${p.channel} for ${p.t2}: ${why}`);
    p.room?.disconnect().catch(() => {});
    if (notify) this.deps.send({ type: 'PROXY_WAN_END', reqId: p.reqId });
  }

  // ───────────── Outputs, only on change ─────────────

  /**
   * PIN tags for native: channels we are in, plus channels we carry (the server accepted that PIN when it opened the
   * proxy), so carried WAN audio goes onto BLE tagged and only matching BLE voice goes up to WAN.
   */
  private pushPins() {
    const c = this.cfg;
    const byChannel = new Map<string, readonly [string, string]>();
    if (c.tier && c.meshOn) {
      for (const p of this.proxies.values()) if (p.room) byChannel.set(norm(p.channel), [p.channel, p.pin]);
      // Our own membership decides what we play, also "no PIN": a carried PIN must never open a channel to us.
      for (const [name, pin] of Object.entries(c.pins)) byChannel.set(norm(name), [name, pin]);
    }
    const entries = pinEntries(byChannel.values());
    const sig = entries.join('\n');
    if (sig === this.pinsSig) return;
    this.pinsSig = sig;
    this.deps.native.setMeshPins(entries);
  }

  private pushNative(local: boolean, mesh: string[], muteWan: boolean, noWan: boolean, flood: boolean) {
    const sig = JSON.stringify([local, mesh, muteWan, noWan, flood]);
    if (sig === this.nativeSig) return;
    this.nativeSig = sig;
    this.deps.native.setWanBridge(local, mesh, muteWan, noWan, flood);
  }

  private pushState(state: BridgeState) {
    const sig = JSON.stringify(state);
    if (sig === this.stateSig) return;
    this.stateSig = sig;
    this.deps.onState(state);
  }
}
