import type { Room } from 'livekit-client';
import { FREE_CHANNELS, LOCAL_TOKENS, Tier, isFreeChannel } from '../types/session';
import { matchesWire } from '../utils/participants';
import type { ControlMessage } from './meshControl';
import type { MeshPeer } from './MeshRelayManager';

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
const MAX_PROXIES = 3;
const MAX_VOICE_PAYLOAD = 1200;
const PROXY_PREFIX = 'proxy-';

export interface BridgeConfig {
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
}

export interface BridgeState {
  /** A pro gateway is bridging WAN audio on our channel. */
  proBridgeHere: boolean;
  /** User whose phone carries our channel, when we are a pro user without WAN. */
  carrier: string | null;
  /** Pro users whose channel this phone carries. */
  carrying: string[];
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
  };
  send(msg: ControlMessage): void;
  getRoom(channel: string): Room | undefined;
  getPin(channel: string): string;
  /** Rejects with ProxyError when the server refuses. */
  openProxy(token: string, channel: string, pin: string, on: ProxyHandlers): Promise<{ room: Room; username: string }>;
  /** We need a WAN proxy but hold no session the server accepts. */
  onProxyAuthNeeded(): void;
  onMeshSpeaker(channel: string, username: string): void;
  onState(state: BridgeState): void;
  log(msg: string): void;
}

interface PeerStatus {
  name: string;
  raw: string;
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

export class WanBridge {
  private cfg: BridgeConfig = {
    username: '', tier: null, authToken: '', channels: [], activeChannel: '', micChannels: [],
    reachable: false, meshOn: false, isGateway: false, peers: [], wanLeft: true,
  };
  private statuses = new Map<string, PeerStatus>();
  private wanters = new Map<string, Map<string, number>>();
  private wantSent = new Map<string, number>();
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
    for (const list of this.wanters.values()) for (const [id, until] of list) if (now >= until) list.delete(id);

    if (!c.tier || !c.meshOn) {
      this.statuses.clear();
      this.request = null;
      for (const key of Array.from(this.proxies.keys())) this.closeProxy(key, 'mesh off', false);
      this.pushNative(false, [], false, false, false);
      this.pushState({ proBridgeHere: false, carrier: null, carrying: [] });
      return;
    }

    const bridged = this.bridgedChannels();
    const needsWanProxy = this.needsProxy();
    this.sendStatus(now, needsWanProxy, bridged);
    this.manageRequest(now, needsWanProxy);
    this.checkProxies(now);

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
      carrier: this.request?.on ? this.request.carrier : null,
      carrying: Array.from(this.proxies.values()).filter((p) => p.room).map((p) => p.t2),
    });
  }

  // ───────────── Mesh control messages ─────────────

  onControl(msg: ControlMessage, sender: string) {
    const c = this.cfg;
    if (!c.tier || !sender) return;
    switch (msg.type) {
      case 'STATUS': {
        const name = bare(sender);
        const br = String(msg.br ?? '');
        if (!this.statuses.has(norm(name))) this.avoid.delete(norm(name)); // back in range: worth another try
        this.statuses.set(norm(name), {
          name,
          raw: sender,
          tier: msg.tier === 'free' || msg.tier === 'pro' ? msg.tier : 'relay',
          wan: msg.wan === true,
          needsWanProxy: msg.needsWanProxy === true,
          activeChannel: String(msg.activeChannel ?? ''),
          bridges: FREE_CHANNELS.filter((f) => br.includes(f[0])),
          at: this.now(),
        });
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

  private isForMe(msg: ControlMessage) {
    const to = String(msg.to ?? '');
    return to !== '' && matchesWire(`P2P:${to}`, to, this.cfg.username);
  }

  private sendStatus(now: number, needsWanProxy: boolean, bridged: string[]) {
    const c = this.cfg;
    const status: ControlMessage = {
      type: 'STATUS',
      tier: c.tier,
      wan: c.reachable && c.tier !== 'relay',
      needsWanProxy,
      activeChannel: c.activeChannel,
      br: bridged.filter(isFreeChannel).map((b) => b[0].toUpperCase()).join(''),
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
    for (const p of this.proxies.values()) {
      if (sameName(evt.channel, p.channel) && matchesWire(evt.sender, bare(evt.sender), p.t2)) {
        this.publish(p.room, TOPIC_UP, evt.data, false);
      }
    }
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
    this.deps.native.injectWanVoice(toText(payload), channel, topic === TOPIC_UP, flood);
    if (topic === TOPIC_UP && identity && norm(identity).startsWith(PROXY_PREFIX)) {
      this.deps.onMeshSpeaker(channel, identity.slice(PROXY_PREFIX.length));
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

  private needsProxy(): boolean {
    const c = this.cfg;
    if (c.tier !== 'pro' || c.reachable || c.isGateway || !c.activeChannel || isFreeChannel(c.activeChannel)) return false;
    if (isLive(this.deps.getRoom(c.activeChannel))) return false;
    // A gateway on the same channel already bridges us.
    return !c.peers.some((p) => p.role === 'gateway' && Boolean(p.channel) && sameName(p.channel ?? '', c.activeChannel));
  }

  private manageRequest(now: number, needed: boolean) {
    const c = this.cfg;
    const r = this.request;
    if (r && (!needed || r.channel !== c.activeChannel)) {
      this.deps.send({ type: 'PROXY_WAN_END', reqId: r.id, to: r.carrier });
      this.request = null;
    }
    if (!needed || now < this.askBlockedUntil) return;

    const cur = this.request;
    if (cur) {
      if (cur.on) {
        if (now - cur.heardAt > PROXY_SILENCE_MS || !this.statuses.get(norm(cur.carrier))?.wan) {
          this.giveUp(now, cur.carrier);
        } else if (now - cur.sentAt > PING_MS) {
          cur.sentAt = now;
          this.deps.send({ type: 'PROXY_WAN_PING', reqId: cur.id, to: cur.carrier });
        }
      } else if (now - cur.sentAt > ASK_RETRY_MS) {
        if (cur.tries >= ASK_TRIES) this.giveUp(now, cur.carrier);
        else this.ask(cur, now);
      }
      if (this.request) return;
    }

    const candidates = Array.from(this.statuses.values())
      .filter((s) => s.wan && s.tier !== 'relay' && now >= (this.avoid.get(norm(s.name)) ?? 0))
      .sort((a, b) => (a.tier === b.tier ? (a.name < b.name ? -1 : 1) : a.tier === 'free' ? -1 : 1));
    if (candidates.length === 0) return;
    if (LOCAL_TOKENS.includes(c.authToken)) {
      this.askBlockedUntil = now + 15000;
      this.deps.onProxyAuthNeeded();
      return;
    }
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

  private giveUp(now: number, carrier: string) {
    this.avoid.set(norm(carrier), now + AVOID_MS);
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

    const p: Proxy = { t2: bare(sender), channel, reqId: String(msg.reqId), room: null, since: this.now() };
    this.proxies.set(key, p);
    let opened: Room | null = null;
    try {
      const { room, username } = await this.deps.openProxy(msg.t2AuthToken, channel, String(msg.pin ?? ''), {
        onData: (payload, topic) => {
          if (this.proxies.get(key) !== p || (topic !== TOPIC_DOWN && topic !== TOPIC_UP)) return;
          if (payload.length <= MAX_VOICE_PAYLOAD) {
            this.deps.native.injectWanVoice(toText(payload), p.channel, false, true);
          }
        },
        onClosed: () => {
          if (this.proxies.get(key) === p && p.room) this.closeProxy(key, 'LiveKit closed', true);
        },
      });
      opened = room;
      // The token must belong to whoever is asking: control messages are readable by the whole mesh.
      if (!matchesWire(sender, bare(sender), username)) throw new ProxyError(403, 'Token does not match sender');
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
        if (now - p.since > PEER_TTL_MS) this.closeProxy(key, 'out of BLE range', true);
      } else if (s.raw.startsWith('GW:') || s.wan) this.closeProxy(key, 'has its own WAN', true);
      // Ignore a status that predates the request.
      else if (s.at > p.since && (!s.needsWanProxy || !sameName(s.activeChannel, p.channel))) {
        this.closeProxy(key, 'no longer needed', true);
      }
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
