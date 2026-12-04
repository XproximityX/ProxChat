import Foundation
import UIKit
import CoreBluetooth
import AVFoundation
import React
import MultipeerConnectivity

/// Receives LiveKit's captured mic audio (10 ms Int16 buffers). Registered through the Objective-C
/// runtime with LKAudioProcessingManager, which only ever sends `renderPCMBuffer:`.
@objc(MeshWebRtcMicSink)
final class MeshWebRtcMicSink: NSObject {
  var onBuffer: ((AVAudioPCMBuffer) -> Void)?
  @objc(renderPCMBuffer:) func renderPCMBuffer(_ buffer: AVAudioPCMBuffer?) {
    if let b = buffer { onBuffer?(b) }
  }
}

/// Any rate -> 8 kHz: windowed-sinc low-pass at the input rate + fractional read (same as Android).
/// The old box filter rounded 44.1 kHz / 8 kHz to 6, producing 7350 samples/s: pitch shift + underruns.
final class MeshResampler {
  let inRate: Double
  private let step: Double
  private let taps: [Float]
  private var hist: [Float]
  private var pos: Double = 0
  init(inRate: Double) {
    self.inRate = inRate
    let st = inRate / 8000.0
    step = st
    var t: [Float] = [1]
    if st > 1 {
      let n = Int(15 * st) * 2 + 1
      let fc = 3500.0 / inRate
      let m = Double(n - 1) / 2
      var raw = [Double](repeating: 0, count: n)
      var sum = 0.0
      for k in 0..<n {
        let x = Double(k) - m
        let sinc = x == 0 ? 2 * fc : sin(2 * Double.pi * fc * x) / (Double.pi * x)
        let w = 0.54 - 0.46 * cos(2 * Double.pi * Double(k) / Double(n - 1))
        raw[k] = sinc * w
        sum += raw[k]
      }
      t = raw.map { Float($0 / sum) }
    }
    taps = t
    hist = [Float](repeating: 0, count: t.count)
  }
  private func fir(_ buf: [Float], _ j: Int) -> Float {
    var a: Float = 0
    for k in 0..<taps.count { a += taps[k] * buf[j - k] }
    return a
  }
  /// Input is in Int16 scale.
  func process(_ input: [Float]) -> [Int16] {
    guard !input.isEmpty else { return [] }
    let h = hist.count
    let buf = hist + input
    var out: [Int16] = []
    out.reserveCapacity(Int(Double(input.count) / step) + 2)
    while pos <= Double(input.count - 1) {
      let f = pos.rounded(.down)
      let frac = Float(pos - f)
      let j = h + Int(f)
      var v = fir(buf, j)
      if frac > 1e-6 { v += frac * (fir(buf, j + 1) - v) }
      out.append(v.isFinite ? Int16(max(-32768, min(32767, v))) : 0)
      pos += step
    }
    pos -= Double(input.count)
    hist = Array(buf.suffix(h))
    return out
  }
}

/// Voice gate with an ambient-compensating noise floor, in dBFS over 20 ms frames (same as Android).
struct MeshTxGate {
  private(set) var floorDb = -50.0
  private(set) var thresholdDb = -38.0
  private var window: [Double] = []         // last 1 s of levels
  private var hang = 0
  private var lastAt: TimeInterval = 0
  private var channel = ""
  private let windowFrames = 50
  private let hangFrames = 23               // 460 ms, so word endings are not clipped

  /// Required level above the floor: wide in quiet rooms, narrow where the mic's AGC compresses loud ambience.
  private static func margin(_ floor: Double) -> Double {
    let curve: [(Double, Double)] = [(-50, 12), (-38, 8), (-18, 4.5), (-12, 3.5)]
    if floor <= curve[0].0 { return curve[0].1 }
    for i in 1..<curve.count where floor <= curve[i].0 {
      let a = curve[i - 1], b = curve[i]
      return a.1 + (b.1 - a.1) * (floor - a.0) / (b.0 - a.0)
    }
    return curve[curve.count - 1].1
  }

  mutating func process(_ db: Double, now: TimeInterval, channel ch: String, trimDb: Double, boostDb: Double) -> Bool {
    // Neither a hangover nor the level history carries over a pause in capture (mute) or onto another channel.
    if now - lastAt > 0.3 || ch != channel { hang = 0; window.removeAll() }
    lastAt = now; channel = ch
    // Digital silence (muted or dead input) says nothing about the room.
    if db > -90 {
      window.append(db)
      if window.count > windowFrames { window.removeFirst() }
    }
    thresholdDb = min(-3, floorDb + MeshTxGate.margin(floorDb) - trimDb)
    let boost = hang == 0 ? boostDb : 0
    let loud = db > min(-3, thresholdDb + boost)
    if loud { hang = hangFrames }
    let open = loud || hang > 0
    if !loud && hang > 0 { hang -= 1 }
    if db > -90 { adapt(db, speech: open) }
    return open
  }

  /// Speech swings by well over 5 dB within a second; machinery does not. Steady sound is therefore learned even while
  /// it holds the gate open (walking into a plant room), otherwise the floor is frozen during speech and hangover.
  private mutating func adapt(_ db: Double, speech: Bool) {
    var target = db
    var rate = 0.0                          // fraction of the gap closed per frame
    let sorted = window.sorted()
    if sorted.count == windowFrames && sorted[windowFrames * 9 / 10] - sorted[windowFrames / 10] < 5 {
      target = sorted[windowFrames / 2]; rate = 0.08            // ~0.25 s
    } else if db < floorDb {
      rate = 0.064                                              // ~0.3 s
    } else if !speech {
      rate = 0.013                                              // ~1.5 s
    }
    floorDb = max(-62, min(-6, floorDb + (target - floorDb) * rate))
  }
}

@objc(MeshNearbyModule)
class MeshNearbyModule: RCTEventEmitter, CBCentralManagerDelegate,
                        CBPeripheralManagerDelegate, CBPeripheralDelegate,
                        MCSessionDelegate, MCNearbyServiceAdvertiserDelegate, MCNearbyServiceBrowserDelegate {

  /// Where a packet arrived from — used for relay exclusion across both transports.
  enum Source {
    case ble(UUID), mc(String)
    var bleId: UUID? { if case .ble(let u) = self { return u }; return nil }
    var mcName: String? { if case .mc(let n) = self { return n }; return nil }
  }

  // ── MultipeerConnectivity (iOS <-> iOS) — all state owned by bleQueue ──
  // One MCSession per remote peer: avoids the 8-peer-per-session cap and isolates failures.
  private let mcServiceType = "workband-mesh"   // <=15 chars, lowercase/digits/hyphen; matches NSBonjourServices
  private var mcPeerID: MCPeerID?
  private var mcAdvertiser: MCNearbyServiceAdvertiser?
  private var mcBrowser: MCNearbyServiceBrowser?
  private var mcSessions: [String: MCSession] = [:]
  private var mcPeers: [String: MCPeerID] = [:]
  private var mcConnected = Set<String>()
  private var mcFound: [String: (MCPeerID, UInt32)] = [:]   // browsed peers (id, discovery nonce)
  private var mcNonce: UInt32 = 0
  private var mcTx = 0; private var mcRx = 0; private var mcSendErrLogged = false

  private let serviceUUID = CBUUID(string: "7B4A0001-574F-524B-4241-4E4400000001")
  private let charUUID    = CBUUID(string: "7B4A0002-574F-524B-4241-4E4400000002")
  private let maxTTL: UInt8 = 8
  private let idxTbl: [Int] = [-1,-1,-1,-1,2,4,6,8,-1,-1,-1,-1,2,4,6,8]
  private let stpTbl: [Int] = [7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767]

  private var encPred: Int = 0; private var encIdx: Int = 0

  private func encodeFramedAdpcm(_ samples: [Int16]) -> Data {
    let hdrPred = encPred; let hdrIdx = encIdx
    var out = Data(capacity: 3 + (samples.count / 2))
    out.append(UInt8((hdrPred >> 8) & 0xFF))
    out.append(UInt8(hdrPred & 0xFF))
    out.append(UInt8(hdrIdx & 0xFF))
    var i = 0
    while i < samples.count {
      let n1 = encSample(Int(samples[i]))
      let n2 = (i + 1 < samples.count) ? encSample(Int(samples[i + 1])) : 0
      out.append(UInt8((n2 << 4) | (n1 & 0x0F)))
      i += 2
    }
    return out
  }

  private func encSample(_ s: Int) -> Int {
    var diff = s - encPred; var sign = 0
    if diff < 0 { sign = 8; diff = -diff }
    let step = stpTbl[encIdx]; var nib = 0; var rem = diff
    if rem >= step        { nib |= 4; rem -= step }
    if rem >= (step >> 1) { nib |= 2; rem -= (step >> 1) }
    if rem >= (step >> 2) { nib |= 1 }
    var vp = step >> 3
    if (nib & 4) != 0 { vp += step }
    if (nib & 2) != 0 { vp += (step >> 1) }
    if (nib & 1) != 0 { vp += (step >> 2) }
    encPred = max(-32768, min(32767, sign != 0 ? encPred - vp : encPred + vp))
    encIdx  = max(0, min(88, encIdx + idxTbl[nib | sign]))
    return nib | sign
  }

  private func decodeFramedAdpcm(_ data: Data) -> [Int16] {
    let bytes = [UInt8](data)
    guard bytes.count > 3 else { return [] }
    var pred = (Int(bytes[0]) << 8) | Int(bytes[1])
    if pred >= 32768 { pred -= 65536 }
    var idx = max(0, min(88, Int(bytes[2])))
    let bodyLen = bytes.count - 3
    var out = [Int16](repeating: 0, count: bodyLen * 2)
    for i in 0..<bodyLen {
      let b = Int(bytes[3 + i])
      for n in 0...1 {
        let c = (n == 0) ? (b & 0x0F) : ((b >> 4) & 0x0F)
        let step = stpTbl[idx]; var vp = step >> 3
        if (c & 4) != 0 { vp += step }
        if (c & 2) != 0 { vp += (step >> 1) }
        if (c & 1) != 0 { vp += (step >> 2) }
        pred = max(-32768, min(32767, (c & 8) != 0 ? pred - vp : pred + vp))
        idx = max(0, min(88, idx + idxTbl[c]))
        out[i * 2 + n] = Int16(pred)
      }
    }
    return out
  }

  struct PeerInfo {
    var name: String; var role: String; var gwHops: Int; var reportedParent: String
    var rssi: Int; var bleId: UUID?; var ts: TimeInterval
    /// Last MC peer this node's packets arrived through (nil if last arrival was BLE).
    var lastHopMc: String? = nil
    /// BLE link ids that carried this node's packets *directly* (ttl == maxTTL) — iOS has two
    /// (its peripheral + its central). Used only to skip duplicate BLE voice to MC-connected peers.
    var directBleIds: Set<UUID> = []
    var channel: String = ""
  }

  private var central: CBCentralManager?
  private var peripheralMgr: CBPeripheralManager?
  private var meshChar: CBMutableCharacteristic?
  private var subscribedCentrals: [CBCentral] = []
  private var discoveredPeripherals: [UUID: CBPeripheral] = [:]
  private var peripheralChars: [UUID: CBCharacteristic] = [:]
  private var peripheralRssi: [UUID: Int] = [:]
  /// Android node tag (manufacturer data) -> peripheral we linked through.
  private var tagPeripheral: [Data: UUID] = [:]
  private var peers: [String: PeerInfo] = [:]
  private var seenIds = Set<UInt32>(); private var seenOrder: [UInt32] = []
  private let bleQueue = DispatchQueue(label: "workband.ble.mesh")
  // inFlightUntil is retained only for non-voice (hello/control) packets.
  // Voice packets (0x02) bypass it entirely — see sendBleToId. FIX 4.
  private var inFlightUntil: [String: TimeInterval] = [:]

  // ── Audio ── engine, player and timers are owned by audioQueue; jitter buffers by audioLock;
  // resampler, sampleAccum and encoder by bleQueue.
  private let audioQueue = DispatchQueue(label: "workband.mesh.audio", qos: .userInteractive)
  private var engine: AVAudioEngine?
  private var playerNode: AVAudioPlayerNode?
  private var engineHasInput = false
  private var voiceProcessingFailed = false
  private var audioTimer: DispatchSourceTimer?
  private var engineStartedAt: TimeInterval = 0
  private var lastEngineFailAt: TimeInterval = 0
  private var micWantedSince: TimeInterval = 0
  private var lastMicWantedAt: TimeInterval = 0
  private let pcmFormat = AVAudioFormat(standardFormatWithSampleRate: 8000, channels: 1)!
  private var inFlightBuffers = 0
  private var playGeneration = 0

  private final class RxStream {
    var q: [[Int16]] = []
    var buffering = true
    var firstAt: TimeInterval = 0
    var lastAt: TimeInterval = 0
  }
  private let frameSamples = 160          // 20 ms @ 8 kHz
  private let jitterPrebuffer = 4         // 80 ms (same as Android)
  private let jitterMax = 14
  private let audioLock = NSLock()
  private var streams: [String: RxStream] = [:]
  private var lastRxTime: TimeInterval = 0
  private var lastTapAt: TimeInterval = 0
  private var webRtcMicAt: TimeInterval = 0
  private var webRtcSink: MeshWebRtcMicSink?
  /// audioLock: last tap buffer that carried real (non-zero) samples. An input unit set up before the session or the
  /// mic permission was ready keeps delivering exact zeros until something rebuilds it (formerly: screen off/on).
  private var lastLiveTapAt: TimeInterval = 0
  private var reconcileKickPending = false        // audioLock: one queued reconcile from the WebRTC thread at a time
  private let maxStreams = 16                     // talkers with a jitter buffer at once

  // Engine rebuild limits (audioQueue). Each rebuild creates a voice-processing I/O unit; rebuilding one every
  // couple of seconds (stalled input, WebRTC taking and releasing the mic) got the iPhone 11 killed within minutes.
  private var lastRebuildAt: TimeInterval = 0
  private var rebuildGap: TimeInterval = 0.5
  private var inputStalls = 0
  private var nextInputRebuildAt: TimeInterval = 0
  private var wasPermitted = false
  private var permissionAsked = false
  private var observers: [NSObjectProtocol] = []
  // Input that delivers taps but only exact zeros: consecutive rebuilds alternate AEC on/off (audioQueue). A second
  // voice-processing unit next to WebRTC's, or one that came up wrong, stays silent however often it is rebuilt.
  private var deafRebuilds = 0
  private var skipAec = false
  private var notReadyCount = 0
  private var engineAec = false
  private var lastInPlaceAt: TimeInterval = 0

  // audioLock: WebRTC mic liveness. A muted LiveKit track can keep WebRTC delivering exact zeros; counting that as
  // "WebRTC owns the mic" discarded our own tap and sent silence.
  private var webRtcSince: TimeInterval = 0
  private var webRtcLiveAt: TimeInterval = 0

  // Diagnostics, sent to JS once a second as MeshAudioDiag and shown in the Mesh Diagnostics header. Counters are
  // under audioLock; dRebuilds, dLastErr and diagTick belong to audioQueue.
  private var dTapBufs = 0, dTapLive = 0, dRtcBufs = 0, dRtcLive = 0, dTxFrames = 0, dRxVoiced = 0, dRxSilent = 0
  private var dMicTotal = 0
  private var dPeakRms: Double = 0
  private var dRebuilds = 0
  private var dLastErr = ""
  private var diagTick = 0                  // audioQueue
  // bleQueue: per-talker noise floor for the RX speaking gate.
  private var rxFloor: [String: Double] = [:]
  private let rxVoiceRms = 0.010            // -40 dBFS: an open mic in a quiet room stays below this
  private let rxFloorRatio = 2.5            // and a noisy mic must rise this far above its own floor
  // bleQueue: TX noise gate (MeshTxGate below). Silence is not transmitted, over BLE or WAN.
  private var txGate = MeshTxGate()
  private var txTrimDb = 0.0                // user trim, positive = more sensitive
  private var txGateWasOpen = false
  private var lastGateEventAt: TimeInterval = 0
  private let rxEchoBoostDb = 14.0          // on the TX gate while our speaker plays voice (same as Android)
  private let rxEchoTail: TimeInterval = 0.3  // and for the acoustic tail after it
  private var lastRxAudioPlayedAt: TimeInterval = 0   // audioLock: non-silent incoming voice out of the speaker
  private var captureEnabled = false      // mic samples (own tap or WebRTC) are wanted right now
  // bleQueue: UI playback indicator throttle and pending-connect bookkeeping.
  private var rxSpeakerAt: [String: TimeInterval] = [:]
  private var discoveredAt: [UUID: TimeInterval] = [:]
  private var cancelledIds = Set<UUID>()
  private var isGateway = false
  private var channelActive = false
  private var hasLinks = false

  private var resampler: MeshResampler?
  private var loopAccum: [Int16] = []
  private var txPacer: DispatchSourceTimer?
  private var txIdleTicks = 0
  private var txQueues: [String: [Data]] = [:]   // per BLE link, drained on CoreBluetooth back-pressure
  private var rxChannels: Set<String>?           // lower-case wire names, nil until JS configures it
  private var wanSpeakers: Set<String> = []      // "channel|gw:identity" already audible over LiveKit
  private var previousName = ""

  // ── WAN bridge (bleQueue) ── flag bits beyond bit0 = gateway; same values as Android.
  private let flagWan: UInt8 = 2         // came over WAN
  private let flagNoWan: UInt8 = 4       // sender must not be bridged to WAN
  private let flagFlood: UInt8 = 8       // carried by a proxy: Android relays must not narrow it to the gateway route
  // Voice of a PIN-protected channel: the 0x02 layout plus a 4-byte PIN tag after the channel name (src/mesh/pinTag.ts).
  // Older builds do not play an unknown type, so they stay silent instead of decoding the tag as audio.
  private let typeVoice: UInt8 = 0x02
  private let typeVoicePin: UInt8 = 0x04
  private let pinTagLen = 4
  private var pinTags: [String: UInt32] = [:]   // bleQueue: lower-cased wire channel -> tag; unlisted = no PIN
  private let tapBatch = 2               // 40 ms of voice per JS event: one event per frame floods the JS thread
  private let maxVoiceBody = 128
  private var tapLocal = false
  private var tapMesh = Set<String>()
  private var wanMuted = false
  private var txFlags: UInt8 = 0
  private struct TapBuf { var data = Data(); var n = 0; var serial = 0 }
  private var taps: [String: TapBuf] = [:]
  private var tapSerial = 0

  private var running = false; private var micLive = false; private var loopbackActive = false
  private var shouldAdvertise = true; private var shouldDiscover = true
  private var endpointName = ""; private var activeChannel = ""
  private var myGwHops: Int = 255; private var myBestParent: String = ""
  private var sampleAccum: [Int16] = []; private var helloTimer: DispatchSourceTimer?
  private var hasListeners = false
  override static func requiresMainQueueSetup() -> Bool { return false }
  override func supportedEvents() -> [String]! { return ["MeshPeersChanged", "MeshDebugLog", "MeshPacketStat", "MeshTxGate", "MeshControlMessage", "MeshVoiceTap", "MeshRxVoice", "MeshAudioDiag"] }
  // Main thread only: at most 20 log lines per second reach JS, the rest are counted.
  private var logWindowAt: TimeInterval = 0; private var logsInWindow = 0; private var logsDropped = 0
  private func emitLog(_ level: String, _ tag: String, _ msg: String) {
    guard hasListeners else { return }
    DispatchQueue.main.async {
      let now = Date().timeIntervalSince1970
      if now - self.logWindowAt >= 1 {
        if self.logsDropped > 0 {
          self.sendEvent(withName: "MeshDebugLog", body: ["level": "WARN", "tag": "Native", "msg": "\(self.logsDropped) log lines dropped"])
        }
        self.logWindowAt = now; self.logsInWindow = 0; self.logsDropped = 0
      }
      guard self.logsInWindow < 20 else { self.logsDropped += 1; return }
      self.logsInWindow += 1
      self.sendEvent(withName: "MeshDebugLog", body: ["level": level, "tag": tag, "msg": msg])
    }
  }
  /// UI playback indicator for a talker whose voice was accepted for playback: at most one event per talker every
  /// 100 ms (JS holds the indicator ~300 ms after the last one). Only frames with sound in them count: an open mic in
  /// silence still sends 50 frames a second, which used to light the talker up as soon as it unmuted. bleQueue only.
  private func emitRxSpeaker(_ sender: String, _ ch: String, _ pcm: [Int16]) {
    guard !sender.isEmpty, !pcm.isEmpty else { return }
    let key = ch.lowercased() + "|" + sender
    var sum = 0.0
    for v in pcm { let f = Double(v) / 32768.0; sum += f * f }
    let rms = (sum / Double(pcm.count)).squareRoot()
    // Noise floor per talker: follows quieter frames at once, louder ones slowly (~4 s), so speech never becomes it.
    if rxFloor.count >= 64 && rxFloor[key] == nil { rxFloor.removeAll() }
    let floor0 = rxFloor[key] ?? rxVoiceRms / rxFloorRatio
    let floor = rms < floor0 ? rms : floor0 + (rms - floor0) * 0.005
    rxFloor[key] = floor
    let voiced = rms >= max(rxVoiceRms, floor * rxFloorRatio)
    audioLock.lock(); if voiced { dRxVoiced += 1 } else { dRxSilent += 1 }; audioLock.unlock()
    guard voiced, hasListeners else { return }
    let now = Date().timeIntervalSince1970
    if now - (rxSpeakerAt[key] ?? 0) < 0.1 { return }
    if rxSpeakerAt.count >= 64 { rxSpeakerAt = rxSpeakerAt.filter { now - $0.value < 1 } }
    rxSpeakerAt[key] = now
    DispatchQueue.main.async { self.sendEvent(withName: "MeshRxVoice", body: ["sender": sender, "channel": ch]) }
  }
  // Coalesced to ~1 event/s per direction: one event per voice packet floods the JS thread. bleQueue only.
  private var statCount: [String: Int] = [:]
  private var statAt: [String: TimeInterval] = [:]
  private func emitStat(_ dir: String) {
    let now = Date().timeIntervalSince1970
    let n = (statCount[dir] ?? 0) + 1
    statCount[dir] = n
    if now - (statAt[dir] ?? 0) < 1.0 { return }
    statCount[dir] = 0; statAt[dir] = now
    guard hasListeners else { return }
    DispatchQueue.main.async { self.sendEvent(withName: "MeshPacketStat", body: ["dir": dir, "count": n]) }
  }
  override func startObserving() { hasListeners = true }
  override func stopObserving() { hasListeners = false }

  // ───────────────────────── Mic capture ─────────────────────────

  /// WebRTC owns the hardware mic whenever a LiveKit track is capturing; the mesh then reuses those
  /// samples instead of starting a second voice-processing input in the same process.
  private func attachWebRtcMic() {
    guard webRtcSink == nil, let mgr = webRtcAudioManager() else { return }
    let sink = MeshWebRtcMicSink()
    sink.onBuffer = { [weak self] buf in self?.onWebRtcMic(buf) }
    let sel = NSSelectorFromString("addLocalAudioRenderer:")
    guard mgr.responds(to: sel) else { return }
    _ = mgr.perform(sel, with: sink)
    webRtcSink = sink
  }
  private func detachWebRtcMic() {
    guard let sink = webRtcSink else { return }
    sink.onBuffer = nil
    webRtcSink = nil
    let sel = NSSelectorFromString("removeLocalAudioRenderer:")
    if let mgr = webRtcAudioManager(), mgr.responds(to: sel) { _ = mgr.perform(sel, with: sink) }
  }
  private func webRtcAudioManager() -> NSObject? {
    guard let cls = NSClassFromString("LKAudioProcessingManager") as? NSObject.Type else {
      emitLog("WARN", "Audio", "WebRTC mic share unavailable"); return nil
    }
    let sel = NSSelectorFromString("sharedInstance")
    guard cls.responds(to: sel) else { return nil }
    return cls.perform(sel)?.takeUnretainedValue() as? NSObject
  }

  /// audioLock held. WebRTC owns the hardware mic while its buffers keep arriving, unless they have been nothing but
  /// exact zeros for 3 s (a muted track): then our own input takes over instead of transmitting digital silence.
  private func webRtcOwnsMicLocked(_ now: TimeInterval) -> Bool {
    return now - webRtcMicAt < 0.3 && (now - webRtcSince < 3.0 || now - webRtcLiveAt < 3.0)
  }

  /// WebRTC audio thread: keep it short.
  private func onWebRtcMic(_ buffer: AVAudioPCMBuffer) {
    let now = Date().timeIntervalSince1970
    let n = Int(buffer.frameLength)
    let rate = buffer.format.sampleRate
    let ch = n > 0 ? buffer.int16ChannelData : nil
    var live = false
    if let ch = ch { let src = ch[0]; for i in 0..<n where src[i] != 0 { live = true; break } }
    audioLock.lock()
    if now - webRtcMicAt >= 0.3 { webRtcSince = now }
    webRtcMicAt = now
    if live { webRtcLiveAt = now }
    let owns = webRtcOwnsMicLocked(now)
    dRtcBufs += 1; if live { dRtcLive += 1 }
    // Every 10 ms buffer used to queue its own reconcile while our input was up: 100 rebuild checks per second.
    let kick = engineHasInput && owns && !reconcileKickPending
    if kick { reconcileKickPending = true }
    audioLock.unlock()
    if kick {
      audioQueue.async { [weak self] in
        guard let self = self else { return }
        self.audioLock.lock(); self.reconcileKickPending = false; self.audioLock.unlock()
        self.reconcileAudio()
      }
    }
    // Only the owner's samples are sent: our own tap and WebRTC together would interleave two streams.
    guard captureEnabled, owns, rate > 0, let ch = ch else { return }
    let src = ch[0]
    var samples = [Float](repeating: 0, count: n)
    for i in 0..<n { samples[i] = Float(src[i]) }
    bleQueue.async { [weak self] in self?.ingestMic(samples, rate: rate) }
  }

  private func onTap(_ buffer: AVAudioPCMBuffer) {
    let now = Date().timeIntervalSince1970
    let n = Int(buffer.frameLength)
    let rate = buffer.format.sampleRate
    var samples = [Float](repeating: 0, count: max(n, 0))
    var live = false
    var readable = n > 0 && rate > 0
    if readable, let f = buffer.floatChannelData {
      let src = f[0]
      for i in 0..<n {
        let v = src[i]
        if v.isFinite { samples[i] = v * 32767.0; if v != 0 { live = true } }
      }
    } else if readable, let s16 = buffer.int16ChannelData {
      let src = s16[0]
      for i in 0..<n { let v = src[i]; samples[i] = Float(v); if v != 0 { live = true } }
    } else { readable = false }
    audioLock.lock()
    lastTapAt = now
    if live { lastLiveTapAt = now }
    dTapBufs += 1; if live { dTapLive += 1 }
    let webRtcOwnsMic = webRtcOwnsMicLocked(now)
    audioLock.unlock()
    guard captureEnabled, !webRtcOwnsMic, readable else { return }
    bleQueue.async { [weak self] in self?.ingestMic(samples, rate: rate) }
  }

  private func ingestMic(_ samples: [Float], rate: Double) {   // bleQueue
    guard running, captureEnabled, rate > 0, !samples.isEmpty else { return }
    var sum: Double = 0
    for v in samples { let f = Double(v) / 32768.0; sum += f * f }
    let level = (sum / Double(samples.count)).squareRoot()
    audioLock.lock(); dMicTotal += 1; if level > dPeakRms { dPeakRms = level }; audioLock.unlock()
    let rs: MeshResampler
    if let cur = resampler, cur.inRate == rate { rs = cur } else { rs = MeshResampler(inRate: rate); resampler = rs }
    let pcm = rs.process(samples)
    if loopbackActive {
      loopAccum.append(contentsOf: pcm)
      while loopAccum.count >= frameSamples {
        enqueuePlaybackSamples("loopback", Array(loopAccum.prefix(frameSamples)))
        loopAccum.removeFirst(frameSamples)
      }
      return
    }
    sampleAccum.append(contentsOf: pcm)
    if sampleAccum.count > frameSamples * 15 { sampleAccum.removeFirst(sampleAccum.count - frameSamples * 8) }
    startTxPacer()
  }

  /// installTap delivers ~100 ms blocks. Sending those as 5-packet bursts starves the receiver between
  /// bursts, so frames leave on a 20 ms clock (two per tick only while catching up).
  private func startTxPacer() {   // bleQueue
    guard txPacer == nil else { return }
    txIdleTicks = 0
    let t = DispatchSource.makeTimerSource(queue: bleQueue)
    t.schedule(deadline: .now(), repeating: .milliseconds(20), leeway: .milliseconds(2))
    t.setEventHandler { [weak self] in self?.txTick() }
    txPacer = t
    t.resume()
  }
  private func stopTxPacer() { txPacer?.cancel(); txPacer = nil }   // bleQueue
  private func txTick() {   // bleQueue
    guard running, sampleAccum.count >= frameSamples else {
      txIdleTicks += 1
      if !running || txIdleTicks > 15 { stopTxPacer() }
      return
    }
    txIdleTicks = 0
    sendVoiceChunk()
    if sampleAccum.count > frameSamples * 8 { sendVoiceChunk() }
  }
  private func sendVoiceChunk() {   // bleQueue
    let chunk = Array(sampleAccum.prefix(frameSamples))
    sampleAccum.removeFirst(frameSamples)
    guard !activeChannel.isEmpty, txGateOpen(chunk) else { return }
    let pid = UInt32.random(in: 1...UInt32.max); _ = markSeen(pid)
    emitStat("tx")
    audioLock.lock(); dTxFrames += 1; audioLock.unlock()
    let body = encodeFramedAdpcm(chunk)
    let pkt = buildPacket(type: typeVoice, ttl: maxTTL, pid: pid, isGw: isGateway, sender: endpointName, ch: activeChannel,
                          body: body, extraFlags: txFlags, pinTag: pinTagOf(activeChannel))
    floodPacket(pkt)
    if tapLocal { tap("local", activeChannel, endpointName, pkt) }
  }

  /// Runs one 20 ms frame through the gate and reports it to JS (at once on open/close, else every 100 ms), which
  /// gates the LiveKit track and draws the meter. While incoming voice plays (plus its tail) a new utterance must be
  /// louder, so a loudspeaker in the same room is not sent back. bleQueue only.
  private func txGateOpen(_ pcm: [Int16]) -> Bool {
    var sum = 0.0
    for v in pcm { let f = Double(v) / 32768.0; sum += f * f }
    let db = 10 * log10(max(sum / Double(max(pcm.count, 1)), 1e-12))
    let now = Date().timeIntervalSince1970
    audioLock.lock(); let playedAt = lastRxAudioPlayedAt; audioLock.unlock()
    let open = txGate.process(db, now: now, channel: activeChannel, trimDb: txTrimDb,
                              boostDb: now - playedAt < rxEchoTail ? rxEchoBoostDb : 0)
    if hasListeners && (open != txGateWasOpen || now - lastGateEventAt >= 0.1) {
      txGateWasOpen = open; lastGateEventAt = now
      let body: [String: Any] = ["open": open, "db": db, "floorDb": txGate.floorDb, "thresholdDb": txGate.thresholdDb]
      DispatchQueue.main.async { self.sendEvent(withName: "MeshTxGate", body: body) }
    }
    return open
  }

  // ───────────────────────── WAN bridge (bleQueue) ─────────────────────────
  // Whole voice packets cross LiveKit data channels with their original pid, so a frame that arrives over both
  // BLE and WAN, or through two gateways, is dropped by markSeen like any other duplicate.

  private func tap(_ kind: String, _ ch: String, _ sender: String, _ pkt: Data) {
    guard pkt.count <= 255 else { return }
    let key = kind + "|" + ch + "|" + sender
    var b = taps[key] ?? TapBuf()
    b.data.append(UInt8(pkt.count)); b.data.append(pkt); b.n += 1
    if b.n == 1 {
      tapSerial += 1
      b.serial = tapSerial
      let serial = tapSerial
      bleQueue.asyncAfter(deadline: .now() + 0.06) { [weak self] in
        guard let self = self, self.taps[key]?.serial == serial else { return }
        self.flushTap(key, kind, ch, sender)
      }
    }
    taps[key] = b
    if b.n >= tapBatch { flushTap(key, kind, ch, sender) }
  }

  private func flushTap(_ key: String, _ kind: String, _ ch: String, _ sender: String) {
    guard let b = taps.removeValue(forKey: key), hasListeners else { return }
    let payload: [String: Any] = ["kind": kind, "channel": ch, "sender": sender, "data": b.data.base64EncodedString()]
    DispatchQueue.main.async { self.sendEvent(withName: "MeshVoiceTap", body: payload) }
  }

  /// The channel always comes from the LiveKit room, never from the packet a remote client sent. The room checked
  /// the PIN, so the frame's own tag is ignored and it goes onto BLE with ours for that channel.
  private func injectOne(_ p: [UInt8], channel: String, play: Bool, flood: Bool) {
    guard p.count >= 10, isVoiceType(p[0]) else { return }
    let pid = (UInt32(p[2]) << 24) | (UInt32(p[3]) << 16) | (UInt32(p[4]) << 8) | UInt32(p[5])
    let sLen = Int(p[8])
    guard sLen > 0, sLen <= 24, p.count >= 10 + sLen else { return }
    let sender = String(decoding: p[9..<(9 + sLen)], as: UTF8.self)
    let hdr = 10 + sLen + Int(p[9 + sLen]) + (p[0] == typeVoicePin ? pinTagLen : 0)
    guard p.count > hdr + 3, p.count - hdr <= maxVoiceBody, !isSelf(sender), markSeen(pid) else { return }
    let body = Data(p[hdr..<p.count])
    let tag = pinTagOf(channel)
    if play && !wanMuted {
      if shouldPlay(sender, wire(channel), tag) {
        emitStat("rx")
        let pcm = decodeFramedAdpcm(body)
        if enqueuePlaybackSamples(sender, pcm) { emitRxSpeaker(sender, channel, pcm) }
      } else if canIndicate(sender, wire(channel), tag) {
        emitRxSpeaker(sender, channel, decodeFramedAdpcm(body))
      }
    }
    if flood {
      floodPacket(buildPacket(type: typeVoice, ttl: maxTTL, pid: pid, isGw: false, sender: sender, ch: channel, body: body,
                              extraFlags: flagWan, pinTag: tag))
    }
  }

  // ───────────────────────── Engine lifecycle (audioQueue) ─────────────────────────

  /// Idempotent: compares what is needed with what is running and rebuilds only on a difference. Runs every
  /// 250 ms, so interruptions, route changes and WebRTC taking/releasing the mic all heal by themselves.
  private func reconcileAudio() {
    let now = Date().timeIntervalSince1970
    guard running else { captureEnabled = false; stopEngine(); return }
    audioLock.lock()
    let webRtcOwnsMic = webRtcOwnsMicLocked(now)
    let recentRx = now - lastRxTime < 3.0
    let tapAt = lastTapAt
    let liveTapAt = lastLiveTapAt
    audioLock.unlock()

    // A gateway with no mesh neighbours has nobody to send to: leave the mic to LiveKit.
    let demand = loopbackActive || (micLive && channelActive && (!isGateway || hasLinks || tapLocal))
    // While LiveKit owns the mic its samples also run the gate, even with no mesh neighbour: JS gates the track by it.
    captureEnabled = loopbackActive || (micLive && channelActive)
    if demand {
      if micWantedSince == 0 { micWantedSince = now }
      lastMicWantedAt = now
    } else { micWantedSince = 0 }
    // Gateway: give LiveKit 1.5 s to publish first. After mute, stay warm 10 s so push-to-talk is instant.
    let graceOver = loopbackActive || !isGateway || now - micWantedSince > 1.5
    let keepWarm = engineHasInput && now - lastMicWantedAt < 10
    let permitted = AVAudioSession.sharedInstance().recordPermission == .granted
    if permitted && !wasPermitted {
      // Cold start: whatever failed while the permission prompt was up (no input, no AEC) gets a clean retry.
      voiceProcessingFailed = false; lastEngineFailAt = 0; inputStalls = 0; nextInputRebuildAt = 0
      rebuildGap = 0.5; lastRebuildAt = 0
    }
    wasPermitted = permitted
    let wantInput = permitted && !webRtcOwnsMic && ((demand && graceOver) || keepWarm)

    // The engine keeps playing silence while the node is on, whether or not a LiveKit room exists. An active session
    // alone does not count as background audio: with the mic muted and nobody talking iOS suspended the app and
    // later killed it. It must already run when the app goes to the background.
    if let eng = engine {
      if engineHasInput && now - liveTapAt < 0.5 { inputStalls = 0; deafRebuilds = 0 }
      let stalled = engineHasInput && now - max(tapAt, engineStartedAt) > 2.0
      // Taps arrive but carry nothing but zeros while we are transmitting: the dead cold-start input.
      let deaf = engineHasInput && demand && !stalled && now - max(liveTapAt, engineStartedAt, micWantedSince) > 2.0
      let broken = (stalled || deaf) && now >= nextInputRebuildAt
      if eng.isRunning && engineHasInput == wantInput && !broken { pumpPlayback(); return }
      // Stopped by a route or configuration change (screen off/on, a call, Bluetooth): start the same engine again
      // before tearing it down. Every rebuild creates a new voice-processing unit, and those are rate limited below.
      if !eng.isRunning && engineHasInput == wantInput && now - lastInPlaceAt > 2.0 {
        lastInPlaceAt = now
        if restartInPlace(eng) { pumpPlayback(); return }
      }
      if now - lastRebuildAt < rebuildGap { if eng.isRunning { pumpPlayback() }; return }
      if broken && engineHasInput == wantInput {
        inputStalls += 1
        nextInputRebuildAt = now + min(20, pow(2, Double(min(inputStalls, 5))))   // 2, 4, 8, 16, 20 s
        if deaf {
          // A fresh unit fixes an input that came up before the session did. One that is just as silent the second
          // time will stay so: alternate with/without echo cancellation until one of them hears something.
          deafRebuilds += 1
          if deafRebuilds >= 2 {
            skipAec = engineAec
            emitLog("WARN", "Audio", "input silent with aec=\(engineAec) (\(deafRebuilds)x): retrying aec=\(!skipAec && !voiceProcessingFailed)")
          }
        }
      }
      // Back-to-back rebuilds (flapping mic owner, an engine that keeps stopping) slow down to one per 4 s.
      rebuildGap = now - lastRebuildAt < 5 ? min(4, rebuildGap * 2) : 0.5
      lastRebuildAt = now
      dRebuilds += 1
      emitLog("BLE", "Audio", "engine rebuild running=\(eng.isRunning) input=\(engineHasInput)->\(wantInput) stalled=\(stalled) deaf=\(deaf) n=\(inputStalls)")
      stopEngine()
    }
    // Nothing to hear or send (a phone call may own the hardware): retry at leisure.
    guard now - lastEngineFailAt > (wantInput || recentRx ? 1.0 : 5.0) else { return }
    startEngine(withInput: wantInput)
    pumpPlayback()
  }

  /// Interruption ended, media services reset, mic permission granted, app back in front: start over now.
  private func forceAudioRebuild(_ why: String) {   // audioQueue
    guard running else { return }
    emitLog("BLE", "Audio", "rebuild: \(why)")
    stopEngine()
    lastEngineFailAt = 0; inputStalls = 0; nextInputRebuildAt = 0
    rebuildGap = 0.5; lastRebuildAt = Date().timeIntervalSince1970
    reconcileAudio()
  }

  /// Category, options and activation come before anything touches the input node: an engine whose input was
  /// first read under another session reports 0 Hz or delivers silence until it is rebuilt.
  private func prepareSession(forInput: Bool) -> Bool {
    // LiveKit (JS policy) owns mode and route once it configured the session: rewriting them here forced a route
    // change mid-call and overrode the earpiece/Bluetooth choice. On a cold start nothing has, so set it all.
    let session = AVAudioSession.sharedInstance()
    do {
      if session.category != .playAndRecord {
        try session.setCategory(.playAndRecord, mode: .videoChat,
                                options: [.mixWithOthers, .allowBluetooth, .allowBluetoothA2DP, .defaultToSpeaker])
      } else {
        // Without mixWithOthers a backgrounded app may not reactivate its session after an interruption.
        let need: AVAudioSession.CategoryOptions = [.mixWithOthers, .allowBluetooth]
        if !session.categoryOptions.isSuperset(of: need) {
          try session.setCategory(.playAndRecord, mode: session.mode, options: session.categoryOptions.union(need))
        }
      }
      try session.setActive(true)
    } catch {
      noteAudioError("session: \(error.localizedDescription)")
      return false
    }
    if forInput && !session.isInputAvailable { noteAudioError("session reports no input") ; return false }
    return true
  }

  private func noteAudioError(_ msg: String) {   // audioQueue
    dLastErr = msg
    emitLog("WARN", "Audio", msg)
  }

  private func startEngine(withInput: Bool) {
    let now = Date().timeIntervalSince1970
    // A session error is reported but no longer skips the input: an already active session (LiveKit's) refusing a
    // category tweak left the mic off for good. Before a23a330 the input was always tried, and that worked.
    _ = prepareSession(forInput: withInput)
    // Without a usable input the engine still plays: incoming voice and background audio do not depend on the mic.
    if withInput, let built = buildEngine(withInput: true) { install(built, input: true); return }
    if withInput { lastEngineFailAt = now }
    if let built = buildEngine(withInput: false) { install(built, input: false) } else { lastEngineFailAt = now }
  }

  private func install(_ built: (AVAudioEngine, AVAudioPlayerNode, Bool), input: Bool) {
    engine = built.0; playerNode = built.1; engineHasInput = input; engineAec = built.2
    engineStartedAt = Date().timeIntervalSince1970
    var fmt = ""
    if input {
      let f = built.0.inputNode.outputFormat(forBus: 0)
      fmt = " \(Int(f.sampleRate)) Hz \(f.channelCount) ch"
    }
    emitLog("BLE", "Audio", "engine started input=\(input) aec=\(built.2)\(fmt)")
  }

  private func buildEngine(withInput: Bool) -> (AVAudioEngine, AVAudioPlayerNode, Bool)? {
    let eng = AVAudioEngine()
    let player = AVAudioPlayerNode()
    var voiceProcessing = false
    if withInput {
      // Voice processing is switched on before anything reads a format (as before a23a330): reading the hardware
      // format first configured the plain I/O unit, and the voice-processing one that replaced it could stay silent.
      #if !targetEnvironment(simulator)
      if !voiceProcessingFailed && !skipAec {
        // Echo cancellation: without it the loudspeaker is re-captured and sent back to the talker.
        do { try eng.inputNode.setVoiceProcessingEnabled(true); voiceProcessing = true }
        catch { voiceProcessingFailed = true; noteAudioError("no AEC: \(error.localizedDescription)") }
      }
      #endif
    }
    eng.attach(player)
    eng.connect(player, to: eng.mainMixerNode, format: pcmFormat)
    if withInput {
      let hw = eng.inputNode.inputFormat(forBus: 0)
      let fmt = eng.inputNode.outputFormat(forBus: 0)
      guard hw.sampleRate > 0, hw.channelCount > 0, fmt.sampleRate > 0, fmt.channelCount > 0 else {
        noteAudioError("input not ready: hw \(hw.sampleRate) Hz \(hw.channelCount) ch, out \(fmt.sampleRate) Hz \(fmt.channelCount) ch aec=\(voiceProcessing)")
        // Usually the route is still settling (retried in 1 s). Three in a row with voice processing: go without it.
        notReadyCount += 1
        if voiceProcessing && notReadyCount >= 3 { skipAec = true; notReadyCount = 0 }
        return nil
      }
      notReadyCount = 0
      // format nil = the bus's own format, so a route change can never make the tap format mismatch the hardware.
      eng.inputNode.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] buffer, _ in self?.onTap(buffer) }
    }
    eng.prepare()
    do { try eng.start() } catch {
      noteAudioError("start err: \(error.localizedDescription) input=\(withInput) aec=\(voiceProcessing)")
      if voiceProcessing { voiceProcessingFailed = true }
      if withInput { eng.inputNode.removeTap(onBus: 0) }
      return nil
    }
    // play() on a stopped engine raises an Objective-C exception (an instant, silent termination).
    guard eng.isRunning else { if withInput { eng.inputNode.removeTap(onBus: 0) }; eng.stop(); return nil }
    player.play()
    return (eng, player, voiceProcessing)
  }

  /// Restarts an engine that the system stopped (configuration change), keeping its I/O unit. The tap is installed
  /// again because the input format may have changed with the route. False: the caller rebuilds it.
  private func restartInPlace(_ eng: AVAudioEngine) -> Bool {   // audioQueue
    playGeneration += 1; inFlightBuffers = 0
    if engineHasInput {
      eng.inputNode.removeTap(onBus: 0)
      let fmt = eng.inputNode.outputFormat(forBus: 0)
      guard fmt.sampleRate > 0, fmt.channelCount > 0 else { return false }
      eng.inputNode.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] buffer, _ in self?.onTap(buffer) }
    }
    eng.prepare()
    do { try eng.start() } catch {
      noteAudioError("restart err: \(error.localizedDescription)")
      return false
    }
    guard eng.isRunning else { return false }
    playerNode?.play()
    engineStartedAt = Date().timeIntervalSince1970
    emitLog("BLE", "Audio", "engine restarted in place input=\(engineHasInput) aec=\(engineAec)")
    return true
  }

  /// Once a second: what the mic path is doing right now, for the Mesh Diagnostics header. Counts are per second
  /// except micFramesTotal. A tap that fires with only zeros shows as micFramesCaptured > 0 with micLiveFrames 0.
  private func emitAudioDiag() {   // audioQueue
    guard hasListeners else { return }
    let now = Date().timeIntervalSince1970
    audioLock.lock()
    let owns = webRtcOwnsMicLocked(now)
    let rtcSeen = now - webRtcMicAt < 0.3
    var b: [String: Any] = [
      "platform": "ios",
      "micFramesCaptured": dTapBufs, "micLiveFrames": dTapLive,
      "webRtcFrames": dRtcBufs, "webRtcLiveFrames": dRtcLive,
      "micFramesTotal": dMicTotal, "micRms": dPeakRms,
      "txFrames": dTxFrames, "rxVoiced": dRxVoiced, "rxSilent": dRxSilent,
    ]
    dTapBufs = 0; dTapLive = 0; dRtcBufs = 0; dRtcLive = 0; dTxFrames = 0; dRxVoiced = 0; dRxSilent = 0; dPeakRms = 0
    audioLock.unlock()
    let state: String
    if let eng = engine {
      state = (engineHasInput ? (engineAec ? "input+aec" : "input") : "output") + (eng.isRunning ? "" : " (stopped)")
    } else { state = "off" }
    b["engineState"] = state
    b["source"] = !captureEnabled ? "idle" : owns ? "webrtc" : engineHasInput ? "tap" : (rtcSeen ? "webrtc-muted" : "none")
    let s = AVAudioSession.sharedInstance()
    let perm: String
    switch s.recordPermission {
    case .granted: perm = "granted"
    case .denied: perm = "denied"
    default: perm = "undetermined"
    }
    b["permission"] = perm
    b["session"] = "\(s.category.rawValue.replacingOccurrences(of: "AVAudioSessionCategory", with: ""))/" +
      "\(s.mode.rawValue.replacingOccurrences(of: "AVAudioSessionMode", with: "")) \(Int(s.sampleRate)) Hz in=\(s.isInputAvailable)"
    b["rebuilds"] = dRebuilds
    b["error"] = dLastErr
    DispatchQueue.main.async { self.sendEvent(withName: "MeshAudioDiag", body: b) }
  }

  private func stopEngine() {
    guard let eng = engine else { return }
    playGeneration += 1; inFlightBuffers = 0
    if engineHasInput { eng.inputNode.removeTap(onBus: 0) }
    playerNode?.stop(); eng.stop()
    engine = nil; playerNode = nil; engineHasInput = false
  }

  /// Once per module: system audio events hop to audioQueue. Engine configuration changes are left to the 250 ms
  /// reconcile (it rebuilds a stopped engine): starting voice processing posts one itself, so forcing a rebuild on it loops.
  private func observeAudioSystem() {
    guard observers.isEmpty else { return }
    let nc = NotificationCenter.default
    observers.append(nc.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: nil) { [weak self] n in
      guard let raw = n.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
            AVAudioSession.InterruptionType(rawValue: raw) == .ended else { return }
      self?.audioQueue.async { self?.forceAudioRebuild("interruption ended") }
    })
    observers.append(nc.addObserver(forName: AVAudioSession.mediaServicesWereResetNotification, object: nil, queue: nil) { [weak self] _ in
      self?.audioQueue.async { self?.resetAecChoice(); self?.forceAudioRebuild("media services reset") }
    })
    observers.append(nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: nil) { [weak self] _ in
      self?.audioQueue.async { self?.onForeground() }
    })
  }

  /// What a screen off/on used to fix by accident: an input that has produced nothing audible since it started is
  /// rebuilt as soon as the app is in front again (also right after the cold-start permission prompt closes).
  private func onForeground() {   // audioQueue
    guard running else { return }
    voiceProcessingFailed = false; inputStalls = 0; nextInputRebuildAt = 0
    let now = Date().timeIntervalSince1970
    audioLock.lock(); let live = lastLiveTapAt; audioLock.unlock()
    if engineHasInput && captureEnabled && now - max(live, engineStartedAt) > 1.0 { forceAudioRebuild("foreground, input silent") }
    else { reconcileAudio() }
  }

  /// Back to echo cancellation first: on a fresh start, a new mic permission or a media server reset.
  private func resetAecChoice() {   // audioQueue
    voiceProcessingFailed = false; skipAec = false; deafRebuilds = 0; notReadyCount = 0
  }

  /// The result is not ignored any more: a grant rebuilds the engine with input right away.
  private func requestMicPermission() {
    let session = AVAudioSession.sharedInstance()
    guard session.recordPermission == .undetermined, !permissionAsked else { return }
    permissionAsked = true
    session.requestRecordPermission { [weak self] granted in
      guard let self = self else { return }
      self.emitLog("BLE", "Audio", "mic permission \(granted ? "granted" : "denied")")
      if granted { self.audioQueue.async { self.resetAecChoice(); self.forceAudioRebuild("mic permission granted") } }
    }
  }

  // ───────────────────────── Playback: per-talker jitter buffers + mixer ─────────────────────────

  /// False when the frame was not queued (empty, or too many talkers at once).
  @discardableResult
  private func enqueuePlaybackSamples(_ sender: String, _ samples: [Int16]) -> Bool {
    guard !samples.isEmpty else { return false }
    let now = Date().timeIntervalSince1970
    audioLock.lock()
    let st: RxStream
    if let cur = streams[sender] { st = cur } else {
      // Idle streams are otherwise only dropped by the mixer, which does not run while the engine is down.
      if streams.count >= maxStreams { streams = streams.filter { now - $0.value.lastAt < 5.0 } }
      guard streams.count < maxStreams else { audioLock.unlock(); return false }
      st = RxStream(); streams[sender] = st
    }
    lastRxTime = now
    let first = st.q.isEmpty
    if first { st.firstAt = now }
    st.q.append(samples); st.lastAt = now
    if st.q.count > jitterMax { st.q.removeFirst(st.q.count - jitterPrebuffer) }
    audioLock.unlock()
    audioQueue.async { [weak self] in self?.kickPlayback() }
    // Flush a short tail that never reaches the prebuffer depth.
    if first { audioQueue.asyncAfter(deadline: .now() + 0.11) { [weak self] in self?.kickPlayback() } }
    return true
  }

  private func kickPlayback() {   // audioQueue
    if let eng = engine, eng.isRunning { pumpPlayback() } else { reconcileAudio() }
  }

  /// One 20 ms frame mixed from every playing talker, or nil when there is nothing to schedule yet.
  private func mixNext(drained: Bool) -> [Int16]? {
    let now = Date().timeIntervalSince1970
    audioLock.lock()
    defer { audioLock.unlock() }
    var mix: [Int32]?
    var starved: [RxStream] = []
    for (key, st) in streams {
      if st.q.isEmpty {
        starved.append(st)
        if now - st.lastAt > 5.0 { streams.removeValue(forKey: key) }
        continue
      }
      if st.buffering {
        if st.q.count < jitterPrebuffer && now - st.firstAt < 0.1 { continue }
        st.buffering = false
      }
      let f = st.q.removeFirst()
      var m = mix ?? [Int32](repeating: 0, count: frameSamples)
      for i in 0..<min(f.count, frameSamples) { m[i] += Int32(f[i]) }
      mix = m
    }
    // An empty queue is only an underrun once the already scheduled audio has run out too.
    if mix != nil || drained { for st in starved { st.buffering = true } }
    guard let m = mix else { return nil }
    return m.map { Int16(max(-32768, min(32767, $0))) }
  }

  private func pumpPlayback() {   // audioQueue
    guard let player = playerNode, let eng = engine, eng.isRunning else { return }
    while inFlightBuffers < 3, let frame = mixNext(drained: inFlightBuffers == 0) {
      guard let buf = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: AVAudioFrameCount(frame.count)),
            let dst = buf.floatChannelData else { return }
      buf.frameLength = AVAudioFrameCount(frame.count)
      let ch0 = dst[0]
      for i in 0..<frame.count { ch0[i] = Float(frame[i]) / 32768.0 }
      var sum = 0.0
      for v in frame { let f = Double(v) / 32768.0; sum += f * f }
      if (sum / Double(frame.count)).squareRoot() >= rxVoiceRms {
        // This buffer is heard after the ones already queued (20 ms each).
        let heardAt = Date().timeIntervalSince1970 + Double(inFlightBuffers) * 0.02
        audioLock.lock(); lastRxAudioPlayedAt = heardAt; audioLock.unlock()
      }
      inFlightBuffers += 1
      let gen = playGeneration
      player.scheduleBuffer(buf) { [weak self] in
        guard let self = self else { return }
        self.audioQueue.async {
          guard gen == self.playGeneration else { return }
          self.inFlightBuffers = max(0, self.inFlightBuffers - 1)
          self.pumpPlayback()
        }
      }
    }
  }

  private func recomputeRoute() {
    if endpointName.hasPrefix("GW:") { myGwHops = 0; myBestParent = endpointName; return }
    let now = Date().timeIntervalSince1970
    var bestHop = 255; var bestScore = Int.min; var chosen = ""
    for (name, p) in peers {
      if (now - p.ts) > 12.0 || p.reportedParent == endpointName || p.gwHops >= 254 { continue }
      let candHop = p.gwHops + 1
      let score = p.rssi + (name == myBestParent ? 15 : 0)
      if candHop < bestHop || (candHop == bestHop && score > bestScore) {
        bestHop = candHop; bestScore = score; chosen = name
      }
    }
    myGwHops = bestHop; myBestParent = chosen
  }

  private func markSeen(_ pid: UInt32) -> Bool {
    if seenIds.contains(pid) { return false }
    seenIds.insert(pid); seenOrder.append(pid)
    while seenOrder.count > 256 { seenIds.remove(seenOrder.removeFirst()) }
    return true
  }

  private func emitPeers() {
    recomputeRoute()
    guard hasListeners else { return }
    let now = Date().timeIntervalSince1970
    var list: [[String: Any]] = []
    for (id, info) in peers where (now - info.ts) < 12.0 {
      list.append(["id": id, "name": info.name, "role": info.role, "gwHops": info.gwHops,
                   "channel": info.channel, "transport": mcConnected.contains(id) ? "mc" : "ble"])
    }
    DispatchQueue.main.async { self.sendEvent(withName: "MeshPeersChanged", body: ["peers": list]) }
  }

  /// pinTag != 0 turns a voice packet (0x02) into PIN-tagged voice (0x04).
  private func buildPacket(type: UInt8, ttl: UInt8, pid: UInt32, isGw: Bool, sender: String, ch: String, body: Data,
                           extraFlags: UInt8 = 0, pinTag: UInt32 = 0) -> Data {
    recomputeRoute()
    let tagged = type == typeVoice && pinTag != 0
    let sb = Data(sender.utf8.prefix(24)); let cb = Data(ch.utf8.prefix(24))
    var d = Data(capacity: 10 + sb.count + cb.count + (tagged ? pinTagLen : 0) + body.count)
    d.append(tagged ? typeVoicePin : type); d.append(ttl)
    var bePid = pid.bigEndian; d.append(Data(bytes: &bePid, count: 4))
    d.append((isGw ? 1 : 0) | extraFlags); d.append(UInt8(max(0, min(255, myGwHops))))
    d.append(UInt8(sb.count)); d.append(sb)
    d.append(UInt8(cb.count)); d.append(cb)
    if tagged { var beTag = pinTag.bigEndian; d.append(Data(bytes: &beTag, count: 4)) }
    d.append(body)
    return d
  }

  private func isVoiceType(_ type: UInt8) -> Bool { type == typeVoice || type == typeVoicePin }
  /// Our tag for a channel (bleQueue); `ch` may already be a wire name.
  private func pinTagOf(_ ch: String) -> UInt32 { pinTags[wire(ch).lowercased()] ?? 0 }

  // Voice bypasses the 100 ms hello/control de-dup window. Every packet goes through a short per-link queue:
  // CoreBluetooth silently drops writeWithoutResponse / updateValue when its own buffer is full.
  private func sendBleToId(_ key: String, packet: Data, targetCentral: CBCentral? = nil, targetPeriph: CBPeripheral? = nil) {
    // Only hellos are rate-limited: a dropped 0x03 is a lost login, sign-up or proxy request.
    if packet.first == 0x01 {
      let now = Date().timeIntervalSince1970
      if let until = inFlightUntil[key], now < until { return }
      inFlightUntil[key] = now + 0.100
    }
    let qKey = (targetCentral != nil ? "C:" : "P:") + key
    var q = txQueues[qKey] ?? []
    if q.count >= 12 { q.removeFirst() }   // drop oldest, keep latency bounded
    q.append(packet)
    txQueues[qKey] = q
    if let c = targetCentral { drainCentral(c) } else if let p = targetPeriph { drainPeripheral(p) }
  }
  private func drainPeripheral(_ p: CBPeripheral) {   // bleQueue
    let key = "P:" + p.identifier.uuidString
    guard let ch = peripheralChars[p.identifier], p.state == .connected else { txQueues.removeValue(forKey: key); return }
    // canSendWriteWithoutResponse can be stuck false before the first write, so force one through if we back up.
    while let q = txQueues[key], let pkt = q.first, p.canSendWriteWithoutResponse || q.count > 6 {
      p.writeValue(pkt, for: ch, type: .withoutResponse)
      txQueues[key] = Array(q.dropFirst())
    }
  }
  private func drainCentral(_ c: CBCentral) {   // bleQueue
    let key = "C:" + c.identifier.uuidString
    guard let ch = meshChar, let mgr = peripheralMgr else { txQueues.removeValue(forKey: key); return }
    while let q = txQueues[key], let pkt = q.first {
      if !mgr.updateValue(pkt, for: ch, onSubscribedCentrals: [c]) { return }   // resumes in peripheralManagerIsReady
      txQueues[key] = Array(q.dropFirst())
    }
  }
  func peripheralIsReady(toSendWriteWithoutResponse peripheral: CBPeripheral) { drainPeripheral(peripheral) }
  func peripheralManagerIsReady(toUpdateSubscribers peripheral: CBPeripheralManager) {
    for c in subscribedCentrals { drainCentral(c) }
  }

  private func sendMc(_ name: String, packet: Data, reliable: Bool) {
    guard let s = mcSessions[name], let pid = mcPeers[name] else { return }
    do { try s.send(packet, toPeers: [pid], with: reliable ? .reliable : .unreliable); mcTx += 1 }
    catch {
      if !mcSendErrLogged { mcSendErrLogged = true; emitLog("WARN", "MC", "send err \(name): \(error.localizedDescription)") }
    }
  }

  private func floodPacket(_ packet: Data, exclude: Source? = nil) {
    let bytes = [UInt8](packet); let now = Date().timeIntervalSince1970
    let excludeId = exclude?.bleId; let excludeMc = exclude?.mcName
    let isVoice = bytes.first.map { isVoiceType($0) } ?? false
    let isUpstreamVoice = isVoice && !endpointName.hasPrefix("GW:") && !myBestParent.isEmpty

    // Track which target received the upstream send so we skip it in the fan-out below,
    // preventing a duplicate send to the same parent peer.
    var upstreamMcSent: String? = nil
    var upstreamBleId: UUID? = nil

    // Upstream voice: send one copy toward the parent for GW routing, then fall through to
    // also deliver locally to all direct neighbors.  Returning early here caused adjacent
    // iOS peers connected via MC to never receive voice when the transmitter had a GW parent.
    if isUpstreamVoice, let p = peers[myBestParent], (now - p.ts) < 12.0 {
      var mcTarget: String? = mcConnected.contains(myBestParent) ? myBestParent : nil
      if mcTarget == nil, let hop = p.lastHopMc, mcConnected.contains(hop) { mcTarget = hop }
      if let m = mcTarget {
        if m != excludeMc { sendMc(m, packet: packet, reliable: false); upstreamMcSent = m }
      } else if let bid = p.bleId, bid != excludeId {
        if let periph = discoveredPeripherals[bid], periph.state == .connected, peripheralChars[bid] != nil {
          sendBleToId(bid.uuidString, packet: packet, targetPeriph: periph); upstreamBleId = bid
        } else if let c = subscribedCentrals.first(where: { $0.identifier == bid }) {
          sendBleToId(bid.uuidString, packet: packet, targetCentral: c); upstreamBleId = bid
        }
      }
    }

    // MC fan-out to all other iOS peers (unreliable for voice, reliable for control).
    // Skip the peer that already received the upstream copy to avoid a duplicate send.
    for name in mcConnected where name != excludeMc && name != upstreamMcSent {
      sendMc(name, packet: packet, reliable: !isVoice)
    }

    // BLE: skip voice to iOS peers already served by MC; hellos still go over BLE so the
    // BLE fallback (lock screen / background) stays warm. Android peers are never on MC.
    // Also skip the BLE peer that received the upstream copy (upstreamBleId).
    var skipBle = Set<UUID>()
    if isVoice { for name in mcConnected { if let p = peers[name] { skipBle.formUnion(p.directBleIds) } } }
    if let sent = upstreamBleId { skipBle.insert(sent) }

    var sentIds = Set<UUID>()
    for (_, p) in peers where (now - p.ts) < 12.0 {
      guard let bid = p.bleId, bid != excludeId, !sentIds.contains(bid), !skipBle.contains(bid) else { continue }
      if let periph = discoveredPeripherals[bid], periph.state == .connected {
        sendBleToId(bid.uuidString, packet: packet, targetPeriph: periph); sentIds.insert(bid)
      }
    }
    for (bid, periph) in discoveredPeripherals where bid != excludeId && !sentIds.contains(bid) && !skipBle.contains(bid) && periph.state == .connected {
      sendBleToId(bid.uuidString, packet: packet, targetPeriph: periph)
    }
    for c in subscribedCentrals where c.identifier != excludeId && !skipBle.contains(c.identifier) {
      sendBleToId(c.identifier.uuidString, packet: packet, targetCentral: c)
    }
  }

  private func wire(_ s: String) -> String { String(decoding: Array(s.utf8.prefix(24)), as: UTF8.self) }
  private func isSelf(_ sender: String) -> Bool {
    return sender == wire(endpointName) || (!previousName.isEmpty && sender == wire(previousName))
  }
  private func refreshLinks() {   // bleQueue
    hasLinks = !subscribedCentrals.isEmpty || !peripheralChars.isEmpty || !mcConnected.isEmpty
  }

  /// Listen gate + PIN gate + WAN de-duplication: a gateway we already hear through LiveKit must not play twice.
  /// `tag` is the frame's PIN tag (0 = none); it must equal ours for the channel, so no PIN or a wrong PIN hears
  /// nothing of a PIN-protected channel, and a PIN channel does not play untagged frames of the same name.
  private func shouldPlay(_ sender: String, _ ch: String, _ tag: UInt32) -> Bool {
    let c = ch.lowercased()
    if let listen = rxChannels { if !listen.contains(c) { return false } }
    else if c != activeChannel.lowercased() { return false }
    if tag != (pinTags[c] ?? 0) { return false }
    return !wanSpeakers.contains("\(c)|\(sender.lowercased())")
  }

  /// A frame that is not played may still light the talker indicator (channel muted on this device): same PIN and
  /// WAN de-duplication gates, no listen gate. JS ignores channels we are not in.
  private func canIndicate(_ sender: String, _ ch: String, _ tag: UInt32) -> Bool {
    let c = ch.lowercased()
    return tag == (pinTags[c] ?? 0) && !wanSpeakers.contains("\(c)|\(sender.lowercased())")
  }

  private func handleIncomingPacket(_ data: Data, source: Source) {
    let sourceId = source.bleId
    let bytes = [UInt8](data)
    guard bytes.count >= 10 else { return }
    let type = bytes[0]; let ttl = bytes[1]
    let pid = (UInt32(bytes[2]) << 24) | (UInt32(bytes[3]) << 16) | (UInt32(bytes[4]) << 8) | UInt32(bytes[5])
    let flags = bytes[6]; let gwHops = Int(bytes[7]); let sLen = Int(bytes[8])
    guard bytes.count >= 10 + sLen else { return }
    let sender = String(decoding: bytes[9..<(9 + sLen)], as: UTF8.self)
    let cLen = Int(bytes[9 + sLen]); let chEnd = 10 + sLen + cLen
    let tagged = type == typeVoicePin
    let hdr = chEnd + (tagged ? pinTagLen : 0)
    guard bytes.count >= hdr else { return }
    let ch = String(decoding: bytes[(10 + sLen)..<chEnd], as: UTF8.self)
    var tag: UInt32 = 0
    if tagged { for i in 0..<pinTagLen { tag = (tag << 8) | UInt32(bytes[chEnd + i]) } }
    guard markSeen(pid) else { return }
    let fromSelf = isSelf(sender)
    // The talker of a WAN packet is not a radio neighbour: it must not enter the peer or routing tables.
    let fromWan = (flags & flagWan) != 0
    if !sender.isEmpty && !fromSelf && !fromWan {
      let role = ((flags & 1) != 0 || sender.hasPrefix("GW:")) ? "gateway" : "peer"
      var repParent = ""
      if type == 0x01 && bytes.count > hdr {
        repParent = String(bytes: Array(bytes[hdr..<bytes.count]), encoding: .utf8) ?? ""
      }
      let existing = peers[sender]; let bid = sourceId ?? existing?.bleId
      let rssi = (bid != nil ? peripheralRssi[bid!] : nil) ?? existing?.rssi ?? -65
      var info = PeerInfo(name: sender, role: role, gwHops: gwHops,
                          reportedParent: type == 0x01 ? repParent : (existing?.reportedParent ?? ""),
                          rssi: rssi, bleId: bid, ts: Date().timeIntervalSince1970)
      info.lastHopMc = source.mcName
      info.directBleIds = existing?.directBleIds ?? []
      if ttl == maxTTL, let sid = sourceId {
        if info.directBleIds.count >= 4 { info.directBleIds.removeAll() }
        info.directBleIds.insert(sid)
      }
      info.channel = ch
      peers[sender] = info
      // The same user after a GW<->P2P switch replaces the old entry instead of counting twice.
      var replaced = false
      if sender.hasPrefix("GW:") { replaced = peers.removeValue(forKey: "P2P:" + String(sender.dropFirst(3))) != nil }
      else if sender.hasPrefix("P2P:") { replaced = peers.removeValue(forKey: "GW:" + String(sender.dropFirst(4))) != nil }
      // Never per voice frame (50/s per talker): only when the UI-visible state changed.
      if existing == nil || replaced || existing?.channel != ch || existing?.role != role { emitPeers() }
    }
    if case .mc = source { mcRx += 1 }
    // Uplink to WAN only BLE voice that is not already there, and only with our PIN tag for that channel, so nobody
    // without the PIN can talk into a PIN room through us. A GW: talker riding a proxy (flagFlood) while its own room
    // connects is still carried (make-before-break).
    let onWanAlready = (flags & (flagWan | flagNoWan)) != 0 || ((flags & 1) != 0 && (flags & flagFlood) == 0)
    if isVoiceType(type) && !fromSelf && !onWanAlready && tapMesh.contains(ch.lowercased()) && tag == pinTagOf(ch) {
      tap("mesh", ch, sender, Data(bytes))
    }
    if isVoiceType(type) && !fromSelf && bytes.count > hdr && !(fromWan && wanMuted) {
      if shouldPlay(sender, ch, tag) {
        emitStat("rx")
        let pcm = decodeFramedAdpcm(Data(bytes[hdr..<bytes.count]))
        if enqueuePlaybackSamples(sender, pcm) { emitRxSpeaker(sender, ch, pcm) }
      } else if canIndicate(sender, ch, tag) {
        emitRxSpeaker(sender, ch, decodeFramedAdpcm(Data(bytes[hdr..<bytes.count])))
      }
    }
    // Also from our own name: a second phone on this account must be detected. Our own echoes fail markSeen.
    if type == 0x03 && bytes.count > hdr && hasListeners {
      let json = String(decoding: bytes[hdr..<bytes.count], as: UTF8.self)
      DispatchQueue.main.async { self.sendEvent(withName: "MeshControlMessage", body: ["sender": sender, "json": json]) }
    }
    if ttl > 1 { var rel = Data(bytes); rel.replaceSubrange(1..<2, with: [ttl - 1]); floodPacket(rel, exclude: source) }
  }

  private func sendHelloNow() {
    guard running else { return }
    let pid = UInt32.random(in: 1...UInt32.max); _ = markSeen(pid)
    let body = Data(myBestParent.utf8.prefix(24))
    floodPacket(buildPacket(type: 0x01, ttl: maxTTL, pid: pid, isGw: endpointName.hasPrefix("GW:"),
                            sender: endpointName, ch: activeChannel, body: body))
  }

  func centralManagerDidUpdateState(_ central: CBCentralManager) {
    emitLog("BLE", "Central", "state=\(central.state.rawValue)")
    if central.state == .poweredOn && running && shouldDiscover {
      central.scanForPeripherals(withServices: [serviceUUID], options: [CBCentralManagerScanOptionAllowDuplicatesKey: true])
    }
  }
  func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral, advertisementData: [String: Any], rssi RSSI: NSNumber) {
    // Android rotates its radio address on every advertising restart: one entry per address seen would grow forever.
    if peripheralRssi.count >= 128 && peripheralRssi[peripheral.identifier] == nil {
      peripheralRssi = peripheralRssi.filter { discoveredPeripherals[$0.key] != nil }
    }
    peripheralRssi[peripheral.identifier] = RSSI.intValue
    if discoveredPeripherals[peripheral.identifier] == nil {
      // Android changes its radio address when it restarts advertising: do not link to the same phone twice.
      if let mfg = advertisementData[CBAdvertisementDataManufacturerDataKey] as? Data,
         mfg.count >= 6, mfg.prefix(2) == Data([0xFF, 0xFF]) {
        let tag = Data(mfg.dropFirst(2).prefix(4))
        if let other = tagPeripheral[tag], discoveredPeripherals[other]?.state == .connected { return }
        if tagPeripheral.count > 64 { tagPeripheral.removeAll() }
        tagPeripheral[tag] = peripheral.identifier
      }
      emitLog("BLE", "Central", "discovered \(peripheral.identifier.uuidString.prefix(8)) rssi=\(RSSI)")
      discoveredPeripherals[peripheral.identifier] = peripheral; peripheral.delegate = self
      discoveredAt[peripheral.identifier] = Date().timeIntervalSince1970; cancelledIds.remove(peripheral.identifier)
      central.connect(peripheral, options: nil)
    }
  }
  func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
    emitLog("BLE", "Central", "connected \(peripheral.identifier.uuidString.prefix(8))")
    peripheral.discoverServices([serviceUUID])
  }
  func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
    let id = peripheral.identifier
    discoveredPeripherals.removeValue(forKey: id); discoveredAt.removeValue(forKey: id)
    peripheralChars.removeValue(forKey: id)
    inFlightUntil.removeValue(forKey: id.uuidString)
    txQueues.removeValue(forKey: "P:" + id.uuidString); refreshLinks()
    if cancelledIds.remove(id) != nil { return }   // we gave up on it (pruneTables): no reconnect
    if running && shouldDiscover {
      // Tracked again so a reconnect that never completes is cancelled instead of pending forever.
      discoveredPeripherals[id] = peripheral; discoveredAt[id] = Date().timeIntervalSince1970
      central.connect(peripheral, options: nil)
    }
  }
  func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
    discoveredPeripherals.removeValue(forKey: peripheral.identifier); discoveredAt.removeValue(forKey: peripheral.identifier)
  }

  /// bleQueue, every hello tick. iOS never times out a pending connect, and Android's rotating addresses leave one
  /// behind per restart; peers that went silent long ago are dropped too.
  private func pruneTables() {
    let now = Date().timeIntervalSince1970
    for (id, p) in discoveredPeripherals where p.state != .connected && now - (discoveredAt[id] ?? now) > 15 {
      discoveredPeripherals.removeValue(forKey: id); discoveredAt.removeValue(forKey: id)
      peripheralChars.removeValue(forKey: id); txQueues.removeValue(forKey: "P:" + id.uuidString)
      if cancelledIds.count >= 64 { cancelledIds.removeAll() }
      cancelledIds.insert(id)
      central?.cancelPeripheralConnection(p)
    }
    for (name, p) in peers where now - p.ts > 60 { peers.removeValue(forKey: name) }
  }
  func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
    for s in peripheral.services ?? [] where s.uuid == serviceUUID { peripheral.discoverCharacteristics([charUUID], for: s) }
  }
  func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
    for c in service.characteristics ?? [] where c.uuid == charUUID {
      peripheralChars[peripheral.identifier] = c; peripheral.setNotifyValue(true, for: c)
    }
  }
  func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) {
    emitLog("BLE", "Central", "notify=\(characteristic.isNotifying) err=\(error?.localizedDescription ?? "none")")
    refreshLinks()
    if characteristic.isNotifying { sendHelloNow() }
  }
  func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
    if let data = characteristic.value { handleIncomingPacket(data, source: .ble(peripheral.identifier)) }
  }


  func peripheralManagerDidUpdateState(_ peripheral: CBPeripheralManager) {
    emitLog("BLE", "Periph", "state=\(peripheral.state.rawValue)")
    if peripheral.state == .poweredOn && running {
      let ch = CBMutableCharacteristic(type: charUUID, properties: [.read, .writeWithoutResponse, .notify], value: nil, permissions: [.readable, .writeable])
      let svc = CBMutableService(type: serviceUUID, primary: true); svc.characteristics = [ch]
      meshChar = ch; peripheral.add(svc)
      if shouldAdvertise { peripheral.startAdvertising([CBAdvertisementDataServiceUUIDsKey: [serviceUUID]]) }
    }
  }
  func peripheralManager(_ peripheral: CBPeripheralManager, central: CBCentral, didSubscribeTo characteristic: CBCharacteristic) {
    if !subscribedCentrals.contains(where: { $0.identifier == central.identifier }) { subscribedCentrals.append(central) }
    refreshLinks()
    emitLog("BLE", "Periph", "subscribed \(central.identifier.uuidString.prefix(8))")
    sendHelloNow()
  }
  func peripheralManager(_ peripheral: CBPeripheralManager, central: CBCentral, didUnsubscribeFrom characteristic: CBCharacteristic) {
    subscribedCentrals.removeAll { $0.identifier == central.identifier }
    inFlightUntil.removeValue(forKey: central.identifier.uuidString)
    txQueues.removeValue(forKey: "C:" + central.identifier.uuidString); refreshLinks()
  }
  func peripheralManager(_ peripheral: CBPeripheralManager, didReceiveWrite requests: [CBATTRequest]) {
    for req in requests { if let val = req.value { handleIncomingPacket(val, source: .ble(req.central.identifier)) } }
  }

  // ───────────────────────── MultipeerConnectivity (iOS <-> iOS) ─────────────────────────
  // MC delegate callbacks arrive on MC's private queues; every one hops to bleQueue.

  /// Name exactly as it appears in the packet sender field (UTF-8 prefix 24), so MC peers map to `peers`.
  private var wireName: String { wire(endpointName) }

  private func startMultipeer() {   // bleQueue
    let name = wireName
    guard running, !name.isEmpty else { return }
    let me = MCPeerID(displayName: name)   // <=24 bytes, well under the 63-byte MC limit
    mcPeerID = me; mcNonce = UInt32.random(in: 1...UInt32.max)
    if shouldAdvertise {
      let adv = MCNearbyServiceAdvertiser(peer: me, discoveryInfo: ["n": String(mcNonce)], serviceType: mcServiceType)
      adv.delegate = self; adv.startAdvertisingPeer(); mcAdvertiser = adv
    }
    if shouldDiscover {
      let br = MCNearbyServiceBrowser(peer: me, serviceType: mcServiceType)
      br.delegate = self; br.startBrowsingForPeers(); mcBrowser = br
    }
    emitLog("BLE", "MC", "started as \(name) adv=\(shouldAdvertise) browse=\(shouldDiscover)")
  }

  private func stopMultipeer() {   // bleQueue
    mcAdvertiser?.stopAdvertisingPeer(); mcAdvertiser?.delegate = nil; mcAdvertiser = nil
    mcBrowser?.stopBrowsingForPeers(); mcBrowser?.delegate = nil; mcBrowser = nil
    for (_, s) in mcSessions { s.delegate = nil; s.disconnect() }
    if !mcSessions.isEmpty { emitLog("BLE", "MC", "disconnected \(mcSessions.count) sessions (teardown)") }
    mcSessions.removeAll(); mcPeers.removeAll(); mcConnected.removeAll(); mcFound.removeAll()
    mcPeerID = nil; mcTx = 0; mcRx = 0; mcSendErrLogged = false
  }

  private func newMcSession() -> MCSession? {
    guard let me = mcPeerID else { return nil }
    let s = MCSession(peer: me, securityIdentity: nil, encryptionPreference: .none)
    s.delegate = self; return s
  }

  private func logMcStats() {   // bleQueue, once per hello tick
    guard mcTx > 0 || mcRx > 0 else { return }
    emitLog("BLE", "MC", "tx=\(mcTx) rx=\(mcRx) peers=\(mcConnected.count)")
    mcTx = 0; mcRx = 0
  }

  // MCNearbyServiceBrowserDelegate
  func browser(_ browser: MCNearbyServiceBrowser, foundPeer peerID: MCPeerID, withDiscoveryInfo info: [String: String]?) {
    bleQueue.async {
      guard self.running, browser === self.mcBrowser, let me = self.mcPeerID, peerID != me else { return }
      let name = peerID.displayName
      self.mcFound[name] = (peerID, UInt32(info?["n"] ?? "") ?? 0)
      self.emitLog("BLE", "MC", "found \(name)")
      self.maybeInvite(name)
    }
  }
  func browser(_ browser: MCNearbyServiceBrowser, lostPeer peerID: MCPeerID) {
    bleQueue.async {
      if self.mcFound[peerID.displayName]?.0 == peerID { self.mcFound.removeValue(forKey: peerID.displayName) }
      self.emitLog("BLE", "MC", "lost \(peerID.displayName)")
    }
  }

  /// bleQueue. Deterministic tie-breaker: only the lexicographically smaller name invites
  /// (per-session nonce breaks equal names). Also re-run each hello tick to retry failed invites.
  private func maybeInvite(_ name: String) {
    guard running, let me = mcPeerID, let br = mcBrowser, let found = mcFound[name] else { return }
    let peerID = found.0; let theirNonce = found.1
    if mcSessions[name] != nil { return }   // connected or invite in flight
    let iInvite = me.displayName < name || (me.displayName == name && mcNonce < theirNonce)
    guard iInvite, let s = newMcSession() else { return }
    mcSessions[name] = s; mcPeers[name] = peerID
    emitLog("BLE", "MC", "invite -> \(name)")
    br.invitePeer(peerID, to: s, withContext: nil, timeout: 10)
  }
  func browser(_ browser: MCNearbyServiceBrowser, didNotStartBrowsingForPeers error: Error) {
    emitLog("ERR", "MC", "browse failed: \(error.localizedDescription) (Local Network permission / NSBonjourServices?)")
  }

  // MCNearbyServiceAdvertiserDelegate
  func advertiser(_ advertiser: MCNearbyServiceAdvertiser, didReceiveInvitationFromPeer peerID: MCPeerID,
                  withContext context: Data?, invitationHandler: @escaping (Bool, MCSession?) -> Void) {
    bleQueue.async {
      let name = peerID.displayName
      guard self.running, advertiser === self.mcAdvertiser, !self.mcConnected.contains(name),
            let s = self.newMcSession() else { invitationHandler(false, nil); return }
      if let old = self.mcSessions[name] { old.delegate = nil; old.disconnect() }
      self.mcSessions[name] = s; self.mcPeers[name] = peerID
      self.emitLog("BLE", "MC", "invite from \(name) -> accept")
      invitationHandler(true, s)
    }
  }
  func advertiser(_ advertiser: MCNearbyServiceAdvertiser, didNotStartAdvertisingPeer error: Error) {
    emitLog("ERR", "MC", "advertise failed: \(error.localizedDescription) (Local Network permission / NSBonjourServices?)")
  }

  // MCSessionDelegate
  func session(_ session: MCSession, peer peerID: MCPeerID, didChange state: MCSessionState) {
    bleQueue.async {
      let name = peerID.displayName
      guard self.mcSessions[name] === session else { return }   // stale session
      switch state {
      case .connected:
        self.mcConnected.insert(name); self.mcPeers[name] = peerID
        self.emitLog("BLE", "MC", "connected \(name) (\(self.mcConnected.count) MC peers)")
        self.refreshLinks(); self.sendHelloNow(); self.emitPeers()
      case .notConnected:
        let was = self.mcConnected.remove(name) != nil
        self.mcSessions.removeValue(forKey: name); self.mcPeers.removeValue(forKey: name)
        session.delegate = nil; self.refreshLinks()
        self.emitLog("BLE", "MC", "\(was ? "disconnected" : "invite failed") \(name) (BLE fallback)")
        self.emitPeers()
      case .connecting:
        self.emitLog("BLE", "MC", "connecting \(name)")
      @unknown default: break
      }
    }
  }
  func session(_ session: MCSession, didReceive data: Data, fromPeer peerID: MCPeerID) {
    bleQueue.async {
      let name = peerID.displayName
      guard self.running, self.mcSessions[name] === session else { return }
      self.handleIncomingPacket(data, source: .mc(name))
    }
  }
  func session(_ session: MCSession, didReceive stream: InputStream, withName streamName: String, fromPeer peerID: MCPeerID) {}
  func session(_ session: MCSession, didStartReceivingResourceWithName resourceName: String, fromPeer peerID: MCPeerID, with progress: Progress) {}
  func session(_ session: MCSession, didFinishReceivingResourceWithName resourceName: String, fromPeer peerID: MCPeerID, at localURL: URL?, withError error: Error?) {}

  private func tearDown() {   // never called on bleQueue or audioQueue
    audioQueue.sync {
      self.audioTimer?.cancel(); self.audioTimer = nil
      self.captureEnabled = false; self.micWantedSince = 0; self.lastMicWantedAt = 0
      self.stopEngine()
    }
    detachWebRtcMic()
    bleQueue.sync {
      self.helloTimer?.cancel(); self.helloTimer = nil
      self.stopTxPacer(); self.sampleAccum.removeAll(); self.loopAccum.removeAll(); self.resampler = nil
      self.stopMultipeer()
      self.central?.stopScan()
      for (_, p) in self.discoveredPeripherals { self.central?.cancelPeripheralConnection(p) }
      self.discoveredPeripherals.removeAll(); self.peripheralChars.removeAll(); self.tagPeripheral.removeAll()
      self.discoveredAt.removeAll(); self.cancelledIds.removeAll(); self.rxSpeakerAt.removeAll(); self.rxFloor.removeAll(); self.peripheralRssi.removeAll()
      self.inFlightUntil.removeAll(); self.txQueues.removeAll(); self.taps.removeAll()
      self.peripheralMgr?.stopAdvertising(); self.peripheralMgr?.removeAllServices()
      self.subscribedCentrals.removeAll(); self.refreshLinks()
    }
    audioLock.lock(); streams.removeAll(); lastRxTime = 0; lastLiveTapAt = 0; audioLock.unlock()
  }

  @objc func startMeshNode(_ name: String, advertise: Bool, discover: Bool, resolve resolver: RCTPromiseResolveBlock, reject rejecter: RCTPromiseRejectBlock) {
    if running {
      if name == endpointName { resolver(true); return }
      let sameUser = name.drop(while: { $0 != ":" }) == endpointName.drop(while: { $0 != ":" })
      if sameUser && advertise == shouldAdvertise && discover == shouldDiscover {
        // GW <-> P2P is only a role change: keep BLE links and the audio engine alive. MultipeerConnectivity
        // identifies peers by name, so only that transport restarts (BLE carries voice meanwhile).
        bleQueue.sync {
          self.emitLog("BLE", "Node", "role switch \(self.endpointName) -> \(name) (links kept)")
          self.stopMultipeer()
          self.previousName = self.endpointName; self.endpointName = name
          self.isGateway = name.hasPrefix("GW:")
          self.peers.removeValue(forKey: self.wire(name)); self.myBestParent = ""; self.myGwHops = 255
          self.refreshLinks()
          self.startMultipeer()
          self.sendHelloNow(); self.emitPeers()
        }
        resolver(true); return
      }
      running = false; tearDown()
    }
    bleQueue.sync {
      self.endpointName = name; self.previousName = ""; self.isGateway = name.hasPrefix("GW:")
      self.shouldAdvertise = advertise; self.shouldDiscover = discover
      self.peers.removeAll(); self.seenIds.removeAll(); self.seenOrder.removeAll(); self.sampleAccum.removeAll()
      self.encPred = 0; self.encIdx = 0
      self.running = true
    }
    observeAudioSystem()
    requestMicPermission()
    central = CBCentralManager(delegate: self, queue: bleQueue); peripheralMgr = CBPeripheralManager(delegate: self, queue: bleQueue)
    attachWebRtcMic()
    bleQueue.async {
      self.startMultipeer()
      self.helloTimer?.cancel()
      let t = DispatchSource.makeTimerSource(queue: self.bleQueue)
      t.schedule(deadline: .now() + 2.5, repeating: 2.5)
      t.setEventHandler { [weak self] in
        guard let self = self, self.running else { return }
        self.refreshLinks(); self.pruneTables()
        self.sendHelloNow(); self.emitPeers(); self.logMcStats()
        for name in Array(self.mcFound.keys) { self.maybeInvite(name) }
      }
      self.helloTimer = t
      t.resume()
    }
    audioQueue.async {
      self.audioTimer?.cancel()
      let t = DispatchSource.makeTimerSource(queue: self.audioQueue)
      t.schedule(deadline: .now(), repeating: 0.25)
      t.setEventHandler { [weak self] in
        guard let self = self else { return }
        self.reconcileAudio()
        self.diagTick += 1
        if self.diagTick % 4 == 0 { self.emitAudioDiag() }
      }
      self.resetAecChoice()
      self.audioTimer = t
      t.resume()
    }
    resolver(true)
  }

  @objc func setActiveMeshChannel(_ ch: String, tx: Bool, resolve resolver: RCTPromiseResolveBlock, reject rejecter: RCTPromiseRejectBlock) {
    bleQueue.sync {
      self.activeChannel = ch
      if !tx { self.inFlightUntil.removeAll() }   // queued speech still drains so the last syllable is kept
    }
    channelActive = !ch.isEmpty; micLive = tx
    if !ch.isEmpty { requestMicPermission() }
    audioQueue.async { [weak self] in self?.reconcileAudio() }
    resolver(true)
  }

  /// listen: channels whose mesh audio may play. wan: "channel|identity" already audible through LiveKit.
  @objc func setMeshRxFilter(_ listen: NSArray, wan: NSArray, resolve resolver: RCTPromiseResolveBlock, reject rejecter: RCTPromiseRejectBlock) {
    var l = Set<String>()
    var w = Set<String>()
    for case let name as String in listen { l.insert(wire(name).lowercased()) }
    for case let entry as String in wan {
      guard let bar = entry.lastIndex(of: "|") else { continue }
      let ch = wire(String(entry[..<bar])).lowercased()
      // Free accounts in LiveKit keep their P2P: name, so both spellings of the talker are the same voice.
      for role in ["GW:", "P2P:"] {
        let who = wire(role + String(entry[entry.index(after: bar)...])).lowercased()
        w.insert(ch + "|" + who)
      }
    }
    bleQueue.sync { self.rxChannels = l; self.wanSpeakers = w }
    resolver(true)
  }

  @objc func sendControlMessage(_ json: String, resolve resolver: @escaping RCTPromiseResolveBlock, reject rejecter: @escaping RCTPromiseRejectBlock) {
    bleQueue.async {
      guard self.running else { rejecter("MESH_ERR", "mesh not running", nil); return }
      let pid = UInt32.random(in: 1...UInt32.max); _ = self.markSeen(pid)
      self.floodPacket(self.buildPacket(type: 0x03, ttl: self.maxTTL, pid: pid, isGw: self.endpointName.hasPrefix("GW:"),
                                        sender: self.endpointName, ch: self.activeChannel, body: Data(json.utf8)))
      resolver(true)
    }
  }

  /// local: emit our own voice frames for remote bridges. mesh: channels whose BLE voice is emitted for uplink.
  /// muteWan: never play voice that came over WAN. noWan: ask gateways not to bridge our voice.
  /// flood: our voice is carried by a proxy, so relays must not narrow it to the gateway route.
  @objc func setWanBridge(_ local: Bool, mesh: NSArray, muteWan: Bool, noWan: Bool, flood: Bool, resolve resolver: RCTPromiseResolveBlock, reject rejecter: RCTPromiseRejectBlock) {
    var m = Set<String>()
    for case let name as String in mesh { m.insert(wire(name).lowercased()) }
    bleQueue.sync {
      self.tapLocal = local; self.tapMesh = m; self.wanMuted = muteWan
      self.txFlags = (noWan ? self.flagNoWan : 0) | (flood ? self.flagFlood : 0)
    }
    audioQueue.async { [weak self] in self?.reconcileAudio() }
    resolver(true)
  }

  /// entries: "channel|tag" with tag as 8 hex digits, one per PIN-protected channel (src/mesh/pinTag.ts).
  @objc func setMeshPins(_ entries: NSArray, resolve resolver: RCTPromiseResolveBlock, reject rejecter: RCTPromiseRejectBlock) {
    var m: [String: UInt32] = [:]
    for case let entry as String in entries {
      guard let bar = entry.lastIndex(of: "|"), let tag = UInt32(entry[entry.index(after: bar)...], radix: 16), tag != 0 else { continue }
      m[wire(String(entry[..<bar])).lowercased()] = tag
    }
    bleQueue.sync { self.pinTags = m }
    resolver(true)
  }

  /// data: base64 of [len][voice packet]... as produced by MeshVoiceTap on another phone.
  @objc func injectWanVoice(_ data: String, channel: String, play: Bool, flood: Bool) {
    guard let raw = Data(base64Encoded: data) else { return }
    let bytes = [UInt8](raw)
    bleQueue.async {
      guard self.running else { return }
      var o = 0
      while o < bytes.count {
        let n = Int(bytes[o])
        if n == 0 || o + 1 + n > bytes.count { break }
        self.injectOne(Array(bytes[(o + 1)..<(o + 1 + n)]), channel: channel, play: play, flood: flood)
        o += 1 + n
      }
    }
  }

  @objc func setMicSensitivityTrim(_ dbOffset: Double) {
    bleQueue.async { self.txTrimDb = dbOffset.isFinite ? max(-8, min(8, dbOffset)) : 0 }
  }

  @objc func startLoopbackTest(_ enabled: Bool, resolve resolver: RCTPromiseResolveBlock, reject rejecter: RCTPromiseRejectBlock) {
    loopbackActive = enabled
    audioQueue.async { [weak self] in self?.reconcileAudio() }
    resolver(true)
  }
  @objc func stopMeshNode(_ resolver: RCTPromiseResolveBlock, reject rejecter: RCTPromiseRejectBlock) {
    running = false; micLive = false; loopbackActive = false; tearDown()
    bleQueue.sync { self.peers.removeAll(); self.emitPeers() }; resolver(true)
  }
}
