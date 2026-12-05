/**
 * Audio routing verification for WAN (LiveKit) and BLE mesh voice.
 *
 * Drives the app's own decision modules (src/audio/*: mic handoff, remote playback gate, mesh target, VOX) through
 * six device configurations. Around them it models what the app cannot run in Node:
 *   - LiveKit: rooms, participants, publications and their mute state, shared through one fake server that can be
 *     unreachable (connect fails; the channel stays joined and the recovery tick retries).
 *   - WebRTC's audio device module per platform: iOS (AudioEngine ADM, RestartEngine mute mode) holds a mic input only
 *     while a room's mic is enabled; Android (JavaAudioDeviceModule) records while any mic track is published.
 *   - The native mesh's mic arbitration, as implemented in plugins/native/MeshNearbyModule.swift (reconcileAudio,
 *     setWebRtcCapture) and MeshNearbyModule.kt (captureLoop, setWebRtcCapture).
 * The model flags every moment at which the mesh's own mic input and WebRTC's are open together: on iOS the second
 * voice-processing unit is silent, on Android a second AudioRecord restarts (and on emulators starves) the input HAL.
 *
 * Run: node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON scripts/verify-audio-routing.ts   (exit code 1 on any failure)
 */
import { MicHandoff, type MicCaptureOptions } from '../src/audio/micHandoff.ts';
import { applyRemoteAudio } from '../src/audio/remotePlayback.ts';
import { meshTarget } from '../src/audio/meshTarget.ts';
import { meshLevelIsSpeech, statsShowSpeech, voxMinLevel } from '../src/audio/vox.ts';

type Platform = 'ios' | 'android';

interface Channel {
  name: string;
  isMuted: boolean;
  isListening: boolean;
}

const OPTIONS: MicCaptureOptions = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const VAD_THRESHOLD = 0.5; // Balanced preset
const SPEECH_RMS = 0.1; // -20 dBFS: normal speech, above the native -38 dBFS TX gate
const isLocal = (name: string) => ['alpha', 'bravo'].includes(name.toLowerCase());
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

// ───────────── Fake LiveKit ─────────────

class FakeTrack {
  private volume: number | undefined;
  getVolume() {
    return this.volume ?? 1; // React Native: 1.0 until set
  }
  setVolume(volume: number) {
    this.volume = volume;
  }
}

class FakePublication {
  readonly track = new FakeTrack();
  private readonly source: FakeRoom;
  subscribed = true;
  enabled = true;
  constructor(source: FakeRoom) {
    this.source = source;
  }
  get isMuted() {
    return !this.source.localParticipant.isMicrophoneEnabled;
  }
  get isDesired() {
    return this.subscribed;
  }
  setSubscribed(subscribed: boolean) {
    this.subscribed = subscribed;
  }
  setEnabled(enabled: boolean) {
    this.enabled = enabled;
  }
}

class FakeLocalParticipant {
  isMicrophoneEnabled = false;
  /** A mic track was published once; LiveKit keeps it published (muted) afterwards. */
  published = false;
  private readonly room: FakeRoom;
  constructor(room: FakeRoom) {
    this.room = room;
  }
  async setMicrophoneEnabled(enabled: boolean, _options?: MicCaptureOptions): Promise<unknown> {
    await settle();
    if (enabled) this.published = true;
    this.isMicrophoneEnabled = enabled;
    this.room.device.hardwareChanged(`LiveKit mic ${enabled ? 'on' : 'off'} in ${this.room.channel}`);
    return undefined;
  }
}

class FakeRoom {
  state: 'connected' | 'disconnected' = 'connected';
  readonly channel: string;
  readonly device: Device;
  readonly localParticipant: FakeLocalParticipant;
  private readonly pubs = new Map<string, FakePublication>();
  constructor(device: Device, channel: string) {
    this.device = device;
    this.channel = channel;
    this.localParticipant = new FakeLocalParticipant(this);
  }
  /** Every other participant connected to this room; a mic publication only once they published one. */
  get remoteParticipants() {
    const out = new Map<string, { identity: string; audioTrackPublications: Map<string, FakePublication> }>();
    for (const other of this.device.world.devices) {
      const room = other.rooms.get(this.channel);
      if (other === this.device || !room || room.state !== 'connected') continue;
      const pubs = new Map<string, FakePublication>();
      if (room.localParticipant.published) {
        let pub = this.pubs.get(other.name);
        if (!pub) {
          pub = new FakePublication(room);
          this.pubs.set(other.name, pub);
        }
        pubs.set('mic', pub);
      }
      out.set(other.name, { identity: other.name, audioTrackPublications: pubs });
    }
    return out;
  }
  publicationOf(talker: string) {
    return this.pubs.get(talker);
  }
}

// ───────────── Native mesh mic arbitration (model of plugins/native) ─────────────

/**
 * How the native mesh answers setWebRtcCapture. 'confirms': as implemented. 'stalls': the flag is set but the
 * confirmation never comes (Kotlin capture thread stuck in AudioRecord.read). 'throws': the call rejects before
 * anything is set (a native build without the method).
 */
type HandoffAnswer = 'confirms' | 'stalls' | 'throws';

class MeshModel {
  readonly device: Device;
  readonly isGateway: boolean;
  readonly answer: HandoffAnswer;
  hasLinks: boolean;
  activeChannel = '';
  micLive = false;
  webRtcCapture = false;
  /** The mesh holds a mic input of its own (iOS voice-processing unit / Android AudioRecord). */
  ownInput = false;
  /** The mesh sends WebRTC's captured samples (onWebRtcMic / AudioRecordSamplesDispatcher). */
  sharesWebRtc = false;
  constructor(device: Device, isGateway: boolean, hasLinks: boolean, answer: HandoffAnswer) {
    this.device = device;
    this.isGateway = isGateway;
    this.hasLinks = hasLinks;
    this.answer = answer;
  }
  setActiveMeshChannel(channel: string, tx: boolean) {
    this.activeChannel = channel;
    this.micLive = tx;
    this.reconcile();
  }
  /** Swift: flag, reconcile on audioQueue, then resolve. Kotlin: flag, resolve once its AudioRecord is closed. */
  async setWebRtcCapture(on: boolean) {
    if (this.answer === 'throws') throw new Error('MeshNearbyModule.setWebRtcCapture is not a function');
    this.webRtcCapture = on;
    await settle();
    this.reconcile();
    if (on && this.answer === 'stalls') await new Promise<never>(() => {});
  }
  get demand() {
    const audience = isLocal(this.activeChannel) || !this.isGateway || this.hasLinks;
    return this.micLive && this.activeChannel !== '' && audience;
  }
  reconcile() {
    // WebRTC owns the mic while JS says so or while its input still delivers buffers.
    const webRtcOwns = this.webRtcCapture || this.device.webRtcInputOpen();
    // iOS keeps its own input warm 10 s after mute (longer than any scenario here); Android closes it at once.
    const keepWarm = this.device.platform === 'ios' && this.ownInput;
    this.ownInput = !webRtcOwns && (this.demand || keepWarm);
    this.sharesWebRtc = this.demand && webRtcOwns;
    this.device.checkMic(`mesh reconcile (${this.activeChannel || 'no channel'})`);
  }
  /** Voice frames leave over BLE on this channel (the TX gate passes speech above -38 dBFS). */
  transmits(channel: string) {
    if (!this.demand || this.activeChannel.toLowerCase() !== channel.toLowerCase()) return false;
    if (this.ownInput) return true;
    return this.sharesWebRtc && this.device.webRtcCaptureReal();
  }
}

// ───────────── Device ─────────────

interface DeviceSpec {
  name: string;
  platform: Platform;
  ble: boolean;
  /** Pro account with WAN: a gateway on the mesh. */
  gateway?: boolean;
  handoff?: HandoffAnswer;
}

/** Short in the model so stalled confirmations do not slow the run; the app uses HANDOFF_CONFIRM_MS. */
const MODEL_CONFIRM_MS = 30;

class Device {
  readonly name: string;
  readonly platform: Platform;
  readonly world: World;
  readonly mesh: MeshModel | null;
  readonly rooms = new Map<string, FakeRoom>();
  readonly handoff: MicHandoff;
  channels: Channel[] = [];
  focusedName = '';
  speaking = false;
  wanAudible: string[] = [];
  readonly conflicts: string[] = [];
  /** What the mic handoff reported (a confirmation that failed or never came). */
  readonly handoffReports: string[] = [];
  /** Channels whose LiveKit room is not up yet (WAN outage while joined): carried over BLE meanwhile. */
  private readonly pendingRooms = new Set<string>();

  constructor(world: World, spec: DeviceSpec) {
    this.world = world;
    this.name = spec.name;
    this.platform = spec.platform;
    // Without BLE hardware startMeshNode rejects: no mesh node, no capture thread, no engine.
    this.mesh = spec.ble ? new MeshModel(this, spec.gateway ?? true, false, spec.handoff ?? 'confirms') : null;
    this.handoff = new MicHandoff(
      (on) => (this.mesh ? this.mesh.setWebRtcCapture(on) : Promise.resolve()),
      () => this.rooms.values(),
      (err) => this.handoffReports.push(err.message),
      MODEL_CONFIRM_MS,
    );
  }

  // ── platform audio ──

  webRtcInputOpen() {
    const live = Array.from(this.rooms.values()).filter((r) => r.state === 'connected');
    return this.platform === 'ios'
      ? live.some((r) => r.localParticipant.isMicrophoneEnabled)
      : live.some((r) => r.localParticipant.published);
  }
  webRtcCaptureReal() {
    return this.webRtcInputOpen() && this.conflicts.length === 0;
  }
  checkMic(when: string) {
    if (this.mesh?.ownInput && this.webRtcInputOpen()) this.conflicts.push(when);
  }
  hardwareChanged(when: string) {
    this.checkMic(when);
    // Swift onWebRtcMic kicks a reconcile when buffers arrive; Kotlin's capture loop sees them on its next read.
    this.mesh?.reconcile();
  }

  // ── what the hooks do ──

  channel(name: string) {
    return this.channels.find((c) => c.name.toLowerCase() === name.toLowerCase());
  }
  private pushMeshTarget() {
    const target = meshTarget(this.channels, this.focusedName);
    this.mesh?.setActiveMeshChannel(target.activeChannel, target.micLive);
  }
  /** useMultiChannelLiveKit.syncMic for one room, with the same handoff calls (syncMicOwner is not awaited there). */
  private async syncMic(name: string) {
    const room = this.rooms.get(name);
    const ch = this.channel(name);
    if (!room || !ch || room.state !== 'connected') return;
    try {
      await this.handoff.setRoomMic(room, !ch.isMuted, OPTIONS);
    } finally {
      this.handoff.sync().catch((err: Error) => this.handoffReports.push(`sync: ${err.message}`));
      await settle();
    }
  }
  /** joinChannel: always joined; the LiveKit room only if connectRoom succeeds, else the channel waits for recovery. */
  async join(name: string, opts: { wanDown?: boolean } = {}) {
    this.channels.push({ name, isMuted: true, isListening: true });
    this.focusedName = name;
    if (!isLocal(name)) {
      if (opts.wanDown || !this.world.liveKitUp) this.pendingRooms.add(name);
      else this.rooms.set(name, new FakeRoom(this, name));
    }
    this.pushMeshTarget();
    await this.world.refresh();
  }
  /** The recovery timer reconnects a channel whose room was down: connectRoom, then syncMic. */
  async connectPending(name: string) {
    if (!this.world.liveKitUp) throw new Error(`${this.name}: LiveKit unreachable`);
    this.pendingRooms.delete(name);
    this.rooms.set(name, new FakeRoom(this, name));
    await this.syncMic(name);
    await this.world.refresh();
  }
  /** One recovery tick: every channel without a room tries connectRoom. */
  async recover() {
    for (const name of Array.from(this.pendingRooms)) await this.connectPending(name).catch(() => {});
  }
  /** syncMembers: this device plus the room's remote participants (the channel card's count). */
  memberCount(name: string) {
    return 1 + (this.rooms.get(name)?.remoteParticipants.size ?? 0);
  }
  async setMuted(name: string, isMuted: boolean) {
    this.channels = this.channels.map((c) => (c.name === name ? { ...c, isMuted } : c));
    // The React effect (setActiveMeshChannel) may run before or after syncMic: both orders are exercised.
    this.pushMeshTarget();
    await this.syncMic(name);
    this.pushMeshTarget();
    await this.world.refresh();
  }
  pttDown(name: string) {
    this.focusedName = name;
    return this.setMuted(name, false);
  }
  pttUp(name: string) {
    return this.setMuted(name, true);
  }
  async toggleListen(name: string) {
    this.channels = this.channels.map((c) => (c.name === name ? { ...c, isListening: !c.isListening } : c));
    await this.world.refresh();
  }
  /** "Mute All" / "Unmute All". */
  async toggleAllListening() {
    const target = !this.channels.some((c) => c.isListening);
    this.channels = this.channels.map((c) => ({ ...c, isListening: target }));
    await this.world.refresh();
  }
  async focus(name: string) {
    this.focusedName = name;
    this.pushMeshTarget();
    await this.world.refresh();
  }
  syncRemoteAudio() {
    this.wanAudible = applyRemoteAudio(
      this.channels,
      (name) => this.rooms.get(name),
      (pub: FakePublication) => pub.track,
    ).map((t) => `${t.channel}|${t.identity}`);
  }

  // ── observations ──

  /** The local speaking indicator, as the 150 ms poll and the MeshAudioLevel listener compute it. */
  vox() {
    for (const ch of this.channels) {
      if (ch.isMuted) continue;
      const room = this.rooms.get(ch.name);
      if (room?.state === 'connected') {
        const level = this.speaking && this.webRtcCaptureReal() ? SPEECH_RMS * 1.2 : 0;
        const stats = new Map([['source', { type: 'media-source', kind: 'audio', audioLevel: level }]]);
        if (statsShowSpeech(stats, voxMinLevel(VAD_THRESHOLD))) return true;
      } else if (this.mesh && this.speaking && (this.mesh.ownInput || this.mesh.sharesWebRtc)) {
        if (meshLevelIsSpeech(SPEECH_RMS, VAD_THRESHOLD)) return true;
      }
    }
    return false;
  }
  meshTarget() {
    return meshTarget(this.channels, this.focusedName);
  }
}

class World {
  readonly devices: Device[] = [];
  /** The SFU behind wss://…/livekit answers; false models Caddy's 502 while only the token server runs. */
  liveKitUp = true;
  /** Device pairs within BLE range of each other. */
  private readonly bleLinks = new Set<string>();
  add(spec: DeviceSpec) {
    const device = new Device(this, spec);
    this.devices.push(device);
    return device;
  }
  linkBle(a: Device, b: Device) {
    if (!a.mesh || !b.mesh) throw new Error('BLE link needs BLE hardware on both');
    this.bleLinks.add(`${a.name}|${b.name}`).add(`${b.name}|${a.name}`);
    a.mesh.hasLinks = b.mesh.hasLinks = true;
    a.mesh.reconcile();
    b.mesh.reconcile();
  }
  /** Room events (TrackMuted/Unmuted/Subscribed) re-run the playback gate on every device. */
  async refresh() {
    await settle();
    for (const d of this.devices) d.syncRemoteAudio();
  }
  /** How `listener` hears `talker` on `channel` right now. */
  hears(listener: Device, talker: Device, channel: string) {
    const ch = listener.channel(channel);
    const listening = ch?.isListening === true;
    const talkerRoom = talker.rooms.get(channel);
    const listenerRoom = listener.rooms.get(channel);
    const pub = listenerRoom?.publicationOf(talker.name);
    const wan =
      listening &&
      talker.speaking &&
      talkerRoom?.state === 'connected' &&
      talkerRoom.localParticipant.isMicrophoneEnabled &&
      talker.webRtcCaptureReal() &&
      listenerRoom?.state === 'connected' &&
      pub !== undefined &&
      pub.enabled &&
      pub.track.getVolume() === 1;
    const ble =
      listening &&
      talker.speaking &&
      this.bleLinks.has(`${talker.name}|${listener.name}`) &&
      talker.mesh?.transmits(channel) === true &&
      listener.mesh !== null &&
      !listener.wanAudible.includes(`${channel}|${talker.name}`);
    return { wan, ble, heard: wan || ble, twice: wan && ble };
  }
}

// ───────────── Runner ─────────────

interface Result {
  name: string;
  checks: number;
  failures: string[];
}

function scenario(name: string) {
  const result: Result = { name, checks: 0, failures: [] };
  const check = (ok: boolean, label: string) => {
    result.checks++;
    console.log(`    ${ok ? 'ok  ' : 'FAIL'} ${label}`);
    if (!ok) result.failures.push(label);
  };
  const expectHears = (world: World, listener: Device, talker: Device, channel: string, via: 'wan' | 'ble' | 'none', label: string) => {
    const h = world.hears(listener, talker, channel);
    const got = h.twice ? 'twice' : h.wan ? 'wan' : h.ble ? 'ble' : 'none';
    check(got === via, `${label}: ${listener.name} hears ${talker.name} on ${channel} via ${got} (expected ${via})`);
  };
  const noConflicts = (...devices: Device[]) => {
    for (const d of devices) {
      check(d.conflicts.length === 0, `${d.name}: never two mic inputs at once${d.conflicts.length ? ` (at: ${d.conflicts.join('; ')})` : ''}`);
    }
  };
  return { result, check, expectHears, noConflicts };
}

const WAN = 'WAN Test';

async function config1() {
  console.log('\n[1] Emulator A (Android, no BLE) <-> Emulator B (Android, no BLE), WAN Test');
  const s = scenario('Emulator <-> Emulator (no BLE)');
  const world = new World();
  const a = world.add({ name: 'EmuA', platform: 'android', ble: false });
  const b = world.add({ name: 'EmuB', platform: 'android', ble: false });
  await a.join(WAN);
  await b.join(WAN);

  // PTT A -> B
  await a.pttDown(WAN);
  a.speaking = true;
  s.check(a.rooms.get(WAN)?.localParticipant.isMicrophoneEnabled === true, 'A: PTT publishes and unmutes the LiveKit mic without a mesh node');
  s.check(a.vox(), 'A: mic/VOX detection triggers from WebRTC capture level (no BLE)');
  s.expectHears(world, b, a, WAN, 'wan', 'PTT');
  a.speaking = false;
  s.check(!a.vox(), 'A: VOX idle in silence');
  await a.pttUp(WAN);
  s.check(a.rooms.get(WAN)?.localParticipant.isMicrophoneEnabled === false, 'A: PTT release mutes the LiveKit mic');

  // PTT B -> A
  await b.pttDown(WAN);
  b.speaking = true;
  s.check(b.vox(), 'B: mic/VOX detection triggers (no BLE)');
  s.expectHears(world, a, b, WAN, 'wan', 'PTT');
  b.speaking = false;
  await b.pttUp(WAN);

  // VOX (open mic) both ways
  await a.setMuted(WAN, false);
  await b.setMuted(WAN, false);
  a.speaking = true;
  s.expectHears(world, b, a, WAN, 'wan', 'open mic');
  a.speaking = false;
  b.speaking = true;
  s.expectHears(world, a, b, WAN, 'wan', 'open mic');
  s.check(b.vox() && !a.vox(), 'VOX follows who is speaking');
  b.speaking = false;
  await a.setMuted(WAN, true);
  a.speaking = true;
  s.expectHears(world, b, a, WAN, 'none', 'mic off');
  s.noConflicts(a, b);
  return s.result;
}

async function config2() {
  console.log('\n[2] iOS hardware (BLE + WAN) -> Android hardware (BLE + WAN), WAN Test');
  const s = scenario('iOS -> Android (BLE + WAN)');
  const world = new World();
  const ios = world.add({ name: 'iPhone', platform: 'ios', ble: true });
  const android = world.add({ name: 'Pixel', platform: 'android', ble: true });
  world.linkBle(ios, android);
  // iOS joins while its room is still down: its voice goes over BLE with the mesh's own input meanwhile.
  await ios.join(WAN, { wanDown: true });
  await android.join(WAN);
  await ios.setMuted(WAN, false);
  ios.speaking = true;
  s.check(ios.mesh?.ownInput === true, 'iOS: before its room connects the mesh captures with its own input');
  s.expectHears(world, android, ios, WAN, 'ble', 'room down');
  // The room connects with the mic open: the handoff must close the mesh input before WebRTC opens its own.
  await ios.connectPending(WAN);
  s.check(ios.mesh?.ownInput === false && ios.mesh.sharesWebRtc, 'iOS: mesh hands its input to WebRTC and relays WebRTC samples');
  s.check(ios.webRtcCaptureReal(), 'iOS: LiveKit track carries live mic audio');
  s.check(ios.vox(), 'iOS: VOX detection triggers');
  s.expectHears(world, android, ios, WAN, 'wan', 'room up');
  s.check(android.wanAudible.includes(`${WAN}|iPhone`), 'Android: drops the BLE copy of a talker it plays over LiveKit');
  ios.speaking = false;
  await ios.setMuted(WAN, true);

  // Push-to-talk again after the mute (a warm mesh input before WAN PTT is exercised in [5]).
  await ios.pttDown(WAN);
  ios.speaking = true;
  s.check(ios.webRtcCaptureReal(), 'iOS: PTT after mute still publishes live audio');
  s.expectHears(world, android, ios, WAN, 'wan', 'PTT');
  ios.speaking = false;
  await ios.pttUp(WAN);
  s.check(!ios.webRtcInputOpen(), 'iOS: a muted LiveKit mic releases the voice-processing input (RestartEngine)');
  s.noConflicts(ios, android);
  return s.result;
}

async function config3() {
  console.log('\n[3] Android hardware (BLE + WAN) -> iOS hardware (BLE + WAN), WAN Test');
  const s = scenario('Android -> iOS (BLE + WAN)');
  const world = new World();
  const android = world.add({ name: 'Pixel', platform: 'android', ble: true });
  const ios = world.add({ name: 'iPhone', platform: 'ios', ble: true });
  world.linkBle(android, ios);
  await android.join(WAN);
  await ios.join(WAN);

  await android.pttDown(WAN);
  android.speaking = true;
  s.check(android.mesh?.ownInput === false, 'Android: no own AudioRecord beside WebRTC while it captures');
  s.check(android.vox(), 'Android: VOX detection triggers');
  s.expectHears(world, ios, android, WAN, 'wan', 'PTT');
  android.speaking = false;
  await android.pttUp(WAN);
  s.check(android.webRtcInputOpen(), 'Android: WebRTC keeps recording while its track is published (muted)');

  // Two-way: both talk at once.
  await android.setMuted(WAN, false);
  await ios.setMuted(WAN, false);
  android.speaking = ios.speaking = true;
  s.expectHears(world, ios, android, WAN, 'wan', 'duplex');
  s.expectHears(world, android, ios, WAN, 'wan', 'duplex');
  android.speaking = ios.speaking = false;
  await android.setMuted(WAN, true);
  await ios.setMuted(WAN, true);
  s.noConflicts(android, ios);
  return s.result;
}

async function config4() {
  console.log('\n[4] Multi-channel WAN: two joined sub-channels, focus, Mute All, per-channel PTT/Speaker');
  const s = scenario('Multi-channel WAN');
  const world = new World();
  const MAIN = 'Ops Base/Main';
  const OPS = 'Ops Base/Field';
  const ios = world.add({ name: 'iPhone', platform: 'ios', ble: true });
  const android = world.add({ name: 'Pixel', platform: 'android', ble: true });
  const emu = world.add({ name: 'Emu', platform: 'android', ble: false });
  world.linkBle(ios, android);
  for (const d of [ios, android, emu]) {
    await d.join(MAIN);
    await d.join(OPS);
  }

  // Focus decides the mesh channel only while every mic is muted.
  await ios.focus(MAIN);
  s.check(ios.meshTarget().activeChannel === MAIN, 'focus selects the mesh channel while all mics are muted');
  await ios.pttDown(OPS);
  await ios.focus(MAIN);
  s.check(ios.meshTarget().activeChannel === OPS, 'a live mic keeps the mesh on its channel when focus moves');
  ios.speaking = true;
  s.expectHears(world, android, ios, OPS, 'wan', 'per-channel PTT');
  s.expectHears(world, android, ios, MAIN, 'none', 'per-channel PTT');
  s.expectHears(world, emu, ios, OPS, 'wan', 'per-channel PTT');
  ios.speaking = false;
  await ios.pttUp(OPS);

  // Main open, then PTT Field and release it: WebRTC keeps the mic for Main throughout.
  await android.setMuted(MAIN, false);
  await android.pttDown(OPS);
  await android.pttUp(OPS);
  s.check(android.handoff.webRtcCapturing && android.mesh?.ownInput === false, 'releasing one channel keeps WebRTC capturing for the other');
  android.speaking = true;
  s.expectHears(world, ios, android, MAIN, 'wan', 'second channel live');
  s.expectHears(world, emu, android, MAIN, 'wan', 'second channel live');

  // Speaker toggle on one channel.
  await emu.toggleListen(MAIN);
  s.expectHears(world, emu, android, MAIN, 'none', 'Speaker off on Main');
  await emu.toggleListen(MAIN);
  s.expectHears(world, emu, android, MAIN, 'wan', 'Speaker back on');

  // The same talker live in both channels is played once.
  await android.setMuted(OPS, false);
  const both = [world.hears(ios, android, MAIN).heard, world.hears(ios, android, OPS).heard].filter(Boolean).length;
  s.check(both === 1, 'a talker live in two shared channels is played once');

  // Mute All / Unmute All.
  await ios.toggleAllListening();
  s.expectHears(world, ios, android, MAIN, 'none', 'Mute All');
  s.expectHears(world, ios, android, OPS, 'none', 'Mute All');
  s.check(
    [MAIN, OPS].every((c) => ios.rooms.get(c)?.publicationOf('Pixel')?.enabled === false),
    'Mute All stops the server sending remote audio (publications disabled)',
  );
  await ios.toggleAllListening();
  s.check(world.hears(ios, android, MAIN).heard || world.hears(ios, android, OPS).heard, 'Unmute All restores playback');
  android.speaking = false;
  s.noConflicts(ios, android, emu);
  return s.result;
}

async function config5() {
  console.log('\n[5] Hybrid: BLE local Alpha + WAN server channel at the same time');
  const s = scenario('Hybrid Alpha + WAN');
  const world = new World();
  const ios = world.add({ name: 'iPhone', platform: 'ios', ble: true });
  const android = world.add({ name: 'Pixel', platform: 'android', ble: true });
  world.linkBle(ios, android);
  for (const d of [ios, android]) {
    await d.join('Alpha');
    await d.join(WAN);
  }

  // iOS: Alpha first (mesh's own input), then WAN while that input is still warm.
  await ios.pttDown('Alpha');
  ios.speaking = true;
  s.check(ios.mesh?.ownInput === true && !ios.webRtcInputOpen(), 'iOS Alpha: the mesh owns the mic, LiveKit publishes nothing');
  s.expectHears(world, android, ios, 'Alpha', 'ble', 'Alpha PTT');
  s.expectHears(world, android, ios, WAN, 'none', 'Alpha PTT');
  await ios.pttUp('Alpha');
  await ios.pttDown(WAN);
  s.check(ios.webRtcCaptureReal(), 'iOS WAN right after Alpha: LiveKit publishes live audio');
  s.expectHears(world, android, ios, WAN, 'wan', 'WAN PTT');
  s.expectHears(world, android, ios, 'Alpha', 'none', 'WAN PTT');
  await ios.pttUp(WAN);
  await ios.pttDown('Alpha');
  s.check(ios.mesh?.ownInput === true, 'iOS Alpha after WAN: the mesh takes the mic back once WebRTC released it');
  s.expectHears(world, android, ios, 'Alpha', 'ble', 'Alpha after WAN');
  ios.speaking = false;
  await ios.pttUp('Alpha');

  // Android: WAN first, then Alpha on WebRTC's still-open AudioRecord.
  await android.pttDown(WAN);
  await android.pttUp(WAN);
  await android.pttDown('Alpha');
  android.speaking = true;
  s.check(android.mesh?.ownInput === false && android.mesh.sharesWebRtc, 'Android Alpha after WAN: mesh relays WebRTC samples, no second AudioRecord');
  s.expectHears(world, ios, android, 'Alpha', 'ble', 'Alpha after WAN');
  android.speaking = false;
  await android.pttUp('Alpha');

  // Both at once on different transports: iOS open mic on WAN, Android PTT on Alpha.
  await ios.setMuted(WAN, false);
  await android.pttDown('Alpha');
  ios.speaking = android.speaking = true;
  s.expectHears(world, android, ios, WAN, 'wan', 'simultaneous');
  s.expectHears(world, ios, android, 'Alpha', 'ble', 'simultaneous');
  s.check(!android.wanAudible.includes('Alpha|iPhone') && !ios.wanAudible.includes('Alpha|Pixel'), 'LiveKit talkers never suppress Alpha voice');
  ios.speaking = android.speaking = false;
  s.noConflicts(ios, android);
  return s.result;
}

async function config6() {
  console.log('\n[6] Emulators over WAN only (virtual BLE, no links) with failing native handoff + iOS hardware, WAN Test');
  const s = scenario('Emulators WAN-only, native handoff stalls/throws');
  const world = new World();
  // Emulators have a (virtual) BLE stack, so a mesh node runs, but nothing reaches them over it: WAN is the only path.
  const emuA = world.add({ name: 'EmuA', platform: 'android', ble: true, handoff: 'stalls' });
  const emuB = world.add({ name: 'EmuB', platform: 'android', ble: true, handoff: 'throws' });
  const ios = world.add({ name: 'iPhone', platform: 'ios', ble: true });
  const all = [emuA, emuB, ios];

  // LiveKit unreachable (proxy 502, token server up): joined in the UI, alone in the channel, nothing heard.
  world.liveKitUp = false;
  for (const d of all) await d.join(WAN);
  s.check(all.every((d) => d.channel(WAN) !== undefined && d.memberCount(WAN) === 1), 'LiveKit down: joined, but each device counts only itself');
  await emuA.pttDown(WAN);
  emuA.speaking = true;
  s.expectHears(world, ios, emuA, WAN, 'none', 'LiveKit down');
  s.expectHears(world, emuB, emuA, WAN, 'none', 'LiveKit down');
  emuA.speaking = false;
  await emuA.pttUp(WAN);

  // LiveKit back: the recovery tick connects every room; counts come from the room before anyone publishes.
  world.liveKitUp = true;
  for (const d of all) await d.recover();
  s.check(all.every((d) => d.rooms.get(WAN)?.state === 'connected'), 'recovery: room.connect() succeeds on every device');
  s.check(all.every((d) => d.memberCount(WAN) === 3), 'every device counts all 3 participants (none has published yet)');

  // Emulator A: the mesh never confirms. The LiveKit mic opens at the deadline and carries live audio.
  await emuA.pttDown(WAN);
  emuA.speaking = true;
  s.check(emuA.rooms.get(WAN)?.localParticipant.isMicrophoneEnabled === true, 'EmuA: stalled handoff still opens the LiveKit mic');
  s.check(emuA.handoffReports.some((r) => r.includes('did not release')), 'EmuA: the missing confirmation is reported');
  s.check(emuA.mesh?.ownInput === false, 'EmuA: the mesh yielded its input on the flag alone');
  s.check(emuA.vox(), 'EmuA: VOX detection triggers from WebRTC capture');
  s.expectHears(world, ios, emuA, WAN, 'wan', 'EmuA PTT');
  s.expectHears(world, emuB, emuA, WAN, 'wan', 'EmuA PTT');
  emuA.speaking = false;
  await emuA.pttUp(WAN);

  // Emulator B: the native call rejects. Same outcome.
  await emuB.pttDown(WAN);
  emuB.speaking = true;
  s.check(emuB.rooms.get(WAN)?.localParticipant.isMicrophoneEnabled === true, 'EmuB: rejected handoff still opens the LiveKit mic');
  s.check(emuB.handoffReports.some((r) => r.includes('not a function')), 'EmuB: the rejection is reported');
  s.expectHears(world, ios, emuB, WAN, 'wan', 'EmuB PTT');
  s.expectHears(world, emuA, emuB, WAN, 'wan', 'EmuB PTT');
  emuB.speaking = false;
  await emuB.pttUp(WAN);

  // Hardware talks: both emulators play it.
  await ios.pttDown(WAN);
  ios.speaking = true;
  s.expectHears(world, emuA, ios, WAN, 'wan', 'iPhone PTT');
  s.expectHears(world, emuB, ios, WAN, 'wan', 'iPhone PTT');
  s.check(ios.handoffReports.length === 0, 'iPhone: its handoff confirms as before (nothing reported)');
  ios.speaking = false;
  await ios.pttUp(WAN);
  s.check(all.every((d) => d.memberCount(WAN) === 3), 'counts stay at 3 after everyone published');
  s.noConflicts(...all);
  return s.result;
}

const results: Result[] = [];
for (const run of [config1, config2, config3, config4, config5, config6]) results.push(await run());

console.log('\nSummary');
for (const r of results) {
  console.log(`  ${r.failures.length === 0 ? 'PASS' : 'FAIL'}  ${r.name} (${r.checks - r.failures.length}/${r.checks} checks)`);
}
const failed = results.filter((r) => r.failures.length > 0).length;
console.log(failed === 0 ? '\nAll configurations pass.' : `\n${failed} configuration(s) failed.`);
process.exitCode = failed === 0 ? 0 : 1;
