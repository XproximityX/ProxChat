import Foundation
import CoreBluetooth
import AVFoundation
import React

@objc(MeshNearbyModule)
class MeshNearbyModule: RCTEventEmitter, CBCentralManagerDelegate,
                        CBPeripheralManagerDelegate, CBPeripheralDelegate {

  private let serviceUUID = CBUUID(string: "7B4A0001-574F-524B-4241-4E4400000001")
  private let charUUID    = CBUUID(string: "7B4A0002-574F-524B-4241-4E4400000002")
  private let maxTTL: UInt8 = 5
  private let idxTbl: [Int] = [-1,-1,-1,-1,2,4,6,8,-1,-1,-1,-1,2,4,6,8]
  private let stpTbl: [Int] = [7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767]

  private var encPred: Int = 0; private var encIdx: Int = 0
  private func resetCodec() { encPred = 0; encIdx = 0 }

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
  }

  private var central: CBCentralManager?
  private var peripheralMgr: CBPeripheralManager?
  private var meshChar: CBMutableCharacteristic?
  private var subscribedCentrals: [CBCentral] = []
  private var discoveredPeripherals: [UUID: CBPeripheral] = [:]
  private var peripheralChars: [UUID: CBCharacteristic] = [:]
  private var peripheralRssi: [UUID: Int] = [:]
  private var peers: [String: PeerInfo] = [:]
  private var seenIds = Set<UInt32>(); private var seenOrder: [UInt32] = []
  private let bleQueue = DispatchQueue(label: "workband.ble.mesh")
  // inFlightUntil is retained only for non-voice (hello/control) packets.
  // Voice packets (0x02) bypass it entirely — see sendBleToId. FIX 4.
  private var inFlightUntil: [String: TimeInterval] = [:]

  private var engine: AVAudioEngine?
  private var playerNode: AVAudioPlayerNode?
  private let pcmFormat = AVAudioFormat(standardFormatWithSampleRate: 8000, channels: 1)!
  private var rxQueue: [[Int16]] = []
  private var inFlightBuffers: Int = 0
  private let audioLock = NSLock()
  private var lastRxTime: TimeInterval = 0

  private var running = false; private var micLive = false; private var loopbackActive = false
  private var shouldAdvertise = true; private var shouldDiscover = true
  private var endpointName = ""; private var activeChannel = ""
  private var myGwHops: Int = 255; private var myBestParent: String = ""
  private var sampleAccum: [Int16] = []; private var helloTimer: Timer?
  private var hasListeners = false
  override static func requiresMainQueueSetup() -> Bool { return false }
  override func supportedEvents() -> [String]! { return ["MeshPeersChanged", "MeshDebugLog", "MeshPacketStat"] }
  private func emitLog(_ level: String, _ tag: String, _ msg: String) {
    guard hasListeners else { return }
    DispatchQueue.main.async { self.sendEvent(withName: "MeshDebugLog", body: ["level": level, "tag": tag, "msg": msg]) }
  }
  private func emitStat(_ dir: String) {
    guard hasListeners else { return }
    DispatchQueue.main.async { self.sendEvent(withName: "MeshPacketStat", body: ["dir": dir]) }
  }
  override func startObserving() { hasListeners = true }
  override func stopObserving() { hasListeners = false }

  private var tapLogged = false
  private func ensureAudioEngineRunning() {
    if !Thread.isMainThread {
      DispatchQueue.main.async { [weak self] in self?.ensureAudioEngineRunning() }
      return
    }
    guard running else { return }
    do {
      try AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .voiceChat, options: [.mixWithOthers, .defaultToSpeaker, .allowBluetooth])
      try AVAudioSession.sharedInstance().setActive(true)
      try AVAudioSession.sharedInstance().overrideOutputAudioPort(.speaker)
    } catch {
      emitLog("ERR", "Audio", "session err: \(error.localizedDescription)")
    }
    if engine == nil {
      let eng = AVAudioEngine(); let player = AVAudioPlayerNode()
      eng.attach(player); eng.connect(player, to: eng.mainMixerNode, format: pcmFormat)
      let input = eng.inputNode
      var hwFormat = input.inputFormat(forBus: 0)
      if hwFormat.sampleRate <= 0 || hwFormat.channelCount == 0 { hwFormat = input.outputFormat(forBus: 0) }
      emitLog("BLE", "Audio", "init hwRate=\(hwFormat.sampleRate) ch=\(hwFormat.channelCount)")
      if hwFormat.sampleRate > 0, hwFormat.channelCount > 0 {
        // FIX 1 — Box-filter (averaging) decimator.
        // The old point-sample loop (src[Int(pos)]) aliased all mic content above
        // 4 kHz (Nyquist for 8 kHz output) back into the voice band, which ADPCM
        // then encoded faithfully, producing crackling on the receiver.
        // Averaging `iStep` consecutive input samples per output sample acts as a
        // brick-wall low-pass and eliminates that aliasing.
        // Both floatChannelData AND int16ChannelData paths are fixed:
        //   • float: cast each Float to Double before accumulating so Swift does
        //     not silently widen a Float+Double mixed expression.
        //   • int16: accumulate into Int32 (not Int16) to avoid overflow, then
        //     divide and clamp back with Int16(clamping:).
        input.installTap(onBus: 0, bufferSize: 1024, format: hwFormat) { [weak self] buffer, _ in
          guard let self = self, self.running else { return }
          if !self.tapLogged { self.tapLogged = true; self.emitLog("BLE", "Audio", "tap active frames=\(buffer.frameLength)") }
          let shouldCapture = self.loopbackActive || (self.micLive && !self.activeChannel.isEmpty)
          guard shouldCapture else { return }
          let srcCount = Int(buffer.frameLength)
          let stepF = hwFormat.sampleRate / 8000.0
          let iStep = max(1, Int(stepF.rounded()))
          var samples: [Int16] = []
          samples.reserveCapacity(srcCount / iStep + 2)
          if let floatData = buffer.floatChannelData {
            let src = floatData.pointee
            var i = 0
            while i + iStep <= srcCount {
              var sum = 0.0
              for k in 0..<iStep { sum += Double(src[i + k]) }
              let avg = max(-1.0, min(1.0, sum / Double(iStep)))
              samples.append(Int16(avg * 32767.0))
              i += iStep
            }
          } else if let int16Data = buffer.int16ChannelData {
            let src = int16Data.pointee
            var i = 0
            while i + iStep <= srcCount {
              var acc: Int32 = 0
              for k in 0..<iStep { acc += Int32(src[i + k]) }
              samples.append(Int16(clamping: acc / Int32(iStep)))
              i += iStep
            }
          } else {
            return
          }
          guard !samples.isEmpty else { return }
          if self.loopbackActive {
            self.enqueuePlaybackSamples(samples)
          } else {
            self.bleQueue.async {
              self.sampleAccum.append(contentsOf: samples)
              while self.sampleAccum.count >= 160 {
                let chunk = Array(self.sampleAccum.prefix(160)); self.sampleAccum.removeFirst(160)
                let pid = UInt32.random(in: 1...UInt32.max); _ = self.markSeen(pid)
                self.emitStat("tx"); self.floodPacket(self.buildPacket(type: 0x02, ttl: self.maxTTL, pid: pid, isGw: self.endpointName.hasPrefix("GW:"),
                                                  sender: self.endpointName, ch: self.activeChannel, body: self.encodeFramedAdpcm(chunk)))
              }
            }
          }
        }
      }
      engine = eng; playerNode = player
    }
    if let eng = engine, !eng.isRunning { do { try eng.start(); emitLog("BLE", "Audio", "engine started") } catch { emitLog("ERR", "Audio", "start err: \(error.localizedDescription)") } }
    playerNode?.play()
    // FIX 5 — Prime the AVAudioPlayerNode with 40 ms of silence (320 frames @
    // 8 kHz) so the hardware render callback always has a buffer to consume on the
    // very first PTT press.  Without this primer the queue is empty when the first
    // real voice buffer is scheduled; the render thread starves for one render
    // cycle and produces a click artefact at the start of each transmission.
    if let player = playerNode,
       let primer = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: 320),
       let dst = primer.floatChannelData {
      primer.frameLength = 320
      let ch0 = dst.pointee
      for i in 0..<320 { ch0[i] = 0.0 }
      audioLock.lock(); inFlightBuffers += 1; audioLock.unlock()
      player.scheduleBuffer(primer) { [weak self] in
        guard let self = self else { return }
        self.audioLock.lock(); self.inFlightBuffers = max(0, self.inFlightBuffers - 1); self.audioLock.unlock()
        self.pumpPlaybackQueue()
      }
    }
    pumpPlaybackQueue()
  }

  private func enqueuePlaybackSamples(_ samples: [Int16]) {
    guard !samples.isEmpty else { return }
    audioLock.lock()
    lastRxTime = Date().timeIntervalSince1970
    if rxQueue.count >= 5 { rxQueue.removeFirst(rxQueue.count - 4) }
    rxQueue.append(samples)
    let needsStart = (engine == nil || !(engine?.isRunning ?? false))
    audioLock.unlock()
    if needsStart { ensureAudioEngineRunning() }
    else { pumpPlaybackQueue() }
  }

  // inFlightBuffers cap raised to 4 (was 3) so there is always at least one
  // extra buffer ahead of the render head, reducing underrun glitches on jitter.
  private func pumpPlaybackQueue() {
    audioLock.lock()
    guard let player = playerNode, let eng = engine, eng.isRunning else { audioLock.unlock(); return }
    while inFlightBuffers < 4 && !rxQueue.isEmpty {
      let frame = rxQueue.removeFirst()
      let count = AVAudioFrameCount(frame.count)
      guard count > 0, let buf = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: count),
            let dst = buf.floatChannelData else { continue }
      buf.frameLength = count
      let ch0 = dst.pointee
      for i in 0..<Int(count) { ch0[i] = Float(frame[i]) / 32768.0 }
      inFlightBuffers += 1
      player.scheduleBuffer(buf) { [weak self] in
        guard let self = self else { return }
        self.audioLock.lock(); self.inFlightBuffers = max(0, self.inFlightBuffers - 1); self.audioLock.unlock()
        self.pumpPlaybackQueue()
      }
    }
    audioLock.unlock()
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
      list.append(["id": id, "name": info.name, "role": info.role, "gwHops": info.gwHops, "transport": "ble"])
    }
    DispatchQueue.main.async { self.sendEvent(withName: "MeshPeersChanged", body: ["peers": list]) }
  }

  private func buildPacket(type: UInt8, ttl: UInt8, pid: UInt32, isGw: Bool, sender: String, ch: String, body: Data) -> Data {
    recomputeRoute()
    let sb = Data(sender.utf8.prefix(24)); let cb = Data(ch.utf8.prefix(24))
    var d = Data(capacity: 10 + sb.count + cb.count + body.count)
    d.append(type); d.append(ttl)
    var bePid = pid.bigEndian; d.append(Data(bytes: &bePid, count: 4))
    d.append(isGw ? 1 : 0); d.append(UInt8(max(0, min(255, myGwHops))))
    d.append(UInt8(sb.count)); d.append(sb)
    d.append(UInt8(cb.count)); d.append(cb)
    d.append(body)
    return d
  }

  // FIX 4 — Voice packets (type 0x02) now bypass the inFlightUntil time-based
  // drop gate entirely.  The old 12 ms window silently dropped 4 out of every 5
  // chunks when the AVAudioEngine tap delivered a large buffer (e.g. 4800 frames
  // @ 48 kHz = 800 samples @ 8 kHz = 5 x 160-sample chunks queued back-to-back
  // in one bleQueue.async block).  CoreBluetooth's internal write queue already
  // provides the necessary backpressure for writeWithoutResponse; we do not need a
  // second application-level throttle on voice.
  // Non-voice (hello/control, type 0x01) packets keep a 100 ms guard so we do not
  // flood the BLE link with redundant hellos from the 2.5 s timer.
  private func sendBleToId(_ key: String, packet: Data, targetCentral: CBCentral? = nil, targetPeriph: CBPeripheral? = nil) {
    let isVoice = (packet.first == 0x02)
    if !isVoice {
      let now = Date().timeIntervalSince1970
      if let until = inFlightUntil[key], now < until { return }
      inFlightUntil[key] = now + 0.100
    }
    if let c = targetCentral, let ch = meshChar {
      _ = peripheralMgr?.updateValue(packet, for: ch, onSubscribedCentrals: [c])
    } else if let p = targetPeriph, let ch = peripheralChars[p.identifier], p.state == .connected {
      p.writeValue(packet, for: ch, type: .withoutResponse)
    }
  }

  private func floodPacket(_ packet: Data, excludeId: UUID? = nil) {
    let bytes = [UInt8](packet); let now = Date().timeIntervalSince1970
    let isUpstreamVoice = (bytes.first == 0x02) && !endpointName.hasPrefix("GW:") && !myBestParent.isEmpty
    var sentIds = Set<UUID>()
    for (name, p) in peers where (now - p.ts) < 12.0 {
      if let bid = p.bleId, bid == excludeId { continue }
      if isUpstreamVoice && name != myBestParent { continue }
      if let bid = p.bleId, let periph = discoveredPeripherals[bid], periph.state == .connected {
        sendBleToId(bid.uuidString, packet: packet, targetPeriph: periph); sentIds.insert(bid)
      }
    }
    if !isUpstreamVoice {
      for (bid, periph) in discoveredPeripherals where bid != excludeId && !sentIds.contains(bid) && periph.state == .connected {
        sendBleToId(bid.uuidString, packet: packet, targetPeriph: periph)
      }
      for c in subscribedCentrals where c.identifier != excludeId {
        sendBleToId(c.identifier.uuidString, packet: packet, targetCentral: c)
      }
    }
  }

  private func handleIncomingPacket(_ data: Data, sourceId: UUID?) {
    let bytes = [UInt8](data)
    guard bytes.count >= 10 else { return }
    let type = bytes[0]; let ttl = bytes[1]
    let pid = (UInt32(bytes[2]) << 24) | (UInt32(bytes[3]) << 16) | (UInt32(bytes[4]) << 8) | UInt32(bytes[5])
    let flags = bytes[6]; let gwHops = Int(bytes[7]); let sLen = Int(bytes[8])
    guard bytes.count >= 10 + sLen else { return }
    let sender = String(bytes: Array(bytes[9..<(9 + sLen)]), encoding: .utf8) ?? ""
    let cLen = Int(bytes[9 + sLen]); let hdr = 10 + sLen + cLen
    guard bytes.count >= hdr else { return }
    let ch = String(bytes: Array(bytes[(10 + sLen)..<hdr]), encoding: .utf8) ?? ""
    guard markSeen(pid) else { return }
    if !sender.isEmpty && sender != endpointName {
      let role = ((flags & 1) != 0 || sender.hasPrefix("GW:")) ? "gateway" : "peer"
      var repParent = ""
      if type == 0x01 && bytes.count > hdr {
        repParent = String(bytes: Array(bytes[hdr..<bytes.count]), encoding: .utf8) ?? ""
      }
      let existing = peers[sender]; let bid = sourceId ?? existing?.bleId
      let rssi = (bid != nil ? peripheralRssi[bid!] : nil) ?? existing?.rssi ?? -65
      peers[sender] = PeerInfo(name: sender, role: role, gwHops: gwHops,
                               reportedParent: type == 0x01 ? repParent : (existing?.reportedParent ?? ""),
                               rssi: rssi, bleId: bid, ts: Date().timeIntervalSince1970)
      emitPeers()
    }
    if type == 0x02 && sender != endpointName && ch.caseInsensitiveCompare(activeChannel) == .orderedSame && data.count > hdr {
      emitStat("rx"); let pcm = decodeFramedAdpcm(data.subdata(in: hdr..<data.count))
      enqueuePlaybackSamples(pcm)
    }
    if ttl > 1 { var rel = Data(bytes); rel.replaceSubrange(1..<2, with: [ttl - 1]); floodPacket(rel, excludeId: sourceId) }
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
    peripheralRssi[peripheral.identifier] = RSSI.intValue
    if discoveredPeripherals[peripheral.identifier] == nil {
      emitLog("BLE", "Central", "discovered \(peripheral.identifier.uuidString.prefix(8)) rssi=\(RSSI)")
      discoveredPeripherals[peripheral.identifier] = peripheral; peripheral.delegate = self
      central.connect(peripheral, options: nil)
    }
  }
  func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
    emitLog("BLE", "Central", "connected \(peripheral.identifier.uuidString.prefix(8))")
    peripheral.discoverServices([serviceUUID])
  }
  func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
    discoveredPeripherals.removeValue(forKey: peripheral.identifier)
    peripheralChars.removeValue(forKey: peripheral.identifier)
    inFlightUntil.removeValue(forKey: peripheral.identifier.uuidString)
    if running && shouldDiscover { central.connect(peripheral, options: nil) }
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
    if characteristic.isNotifying { sendHelloNow() }
  }
  func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
    if let data = characteristic.value { handleIncomingPacket(data, sourceId: peripheral.identifier) }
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
    emitLog("BLE", "Periph", "subscribed \(central.identifier.uuidString.prefix(8))")
    sendHelloNow()
  }
  func peripheralManager(_ peripheral: CBPeripheralManager, central: CBCentral, didUnsubscribeFrom characteristic: CBCharacteristic) {
    subscribedCentrals.removeAll { $0.identifier == central.identifier }
    inFlightUntil.removeValue(forKey: central.identifier.uuidString)
  }
  func peripheralManager(_ peripheral: CBPeripheralManager, didReceiveWrite requests: [CBATTRequest]) {
    for req in requests { if let val = req.value { handleIncomingPacket(val, sourceId: req.central.identifier) } }
  }

  private func tearDown() {
    helloTimer?.invalidate(); helloTimer = nil
    central?.stopScan(); for (_, p) in discoveredPeripherals { central?.cancelPeripheralConnection(p) }
    discoveredPeripherals.removeAll(); peripheralChars.removeAll(); inFlightUntil.removeAll()
    peripheralMgr?.stopAdvertising(); peripheralMgr?.removeAllServices(); subscribedCentrals.removeAll()
    engine?.inputNode.removeTap(onBus: 0); playerNode?.stop(); engine?.stop()
    engine = nil; playerNode = nil; tapLogged = false
    audioLock.lock(); rxQueue.removeAll(); inFlightBuffers = 0; audioLock.unlock()
  }

  // FIX 2 — Pre-warm audio engine on node start: GW playback is live before
  // the first P2P voice packet arrives, eliminating the cold-start silent race.
  @objc func startMeshNode(_ name: String, advertise: Bool, discover: Bool, resolve resolver: RCTPromiseResolveBlock, reject rejecter: RCTPromiseRejectBlock) {
    if running { if name == endpointName { resolver(true); return }; running = false; tearDown() }
    endpointName = name; shouldAdvertise = advertise; shouldDiscover = discover
    peers.removeAll(); seenIds.removeAll(); seenOrder.removeAll(); sampleAccum.removeAll(); resetCodec(); running = true
    AVAudioSession.sharedInstance().requestRecordPermission { _ in }
    central = CBCentralManager(delegate: self, queue: bleQueue); peripheralMgr = CBPeripheralManager(delegate: self, queue: bleQueue)
    DispatchQueue.main.async { self.ensureAudioEngineRunning() }
    DispatchQueue.main.async {
      self.helloTimer?.invalidate()
      self.helloTimer = Timer.scheduledTimer(withTimeInterval: 2.5, repeats: true) { [weak self] _ in
        guard let self = self, self.running else { return }
        self.sendHelloNow(); self.emitPeers()
        if let eng = self.engine, eng.isRunning, !self.micLive, !self.loopbackActive,
           (Date().timeIntervalSince1970 - self.lastRxTime) > 3.0 {
          self.playerNode?.stop(); eng.stop()
        }
      }
    }
    resolver(true)
  }

  // FIX 3 — Remove hasBle guard: start engine for any non-empty channel so the
  // GW receiver pipeline is live regardless of BLE connection state at call time.
  @objc func setActiveMeshChannel(_ ch: String, tx: Bool, resolve resolver: RCTPromiseResolveBlock, reject rejecter: RCTPromiseRejectBlock) {
    activeChannel = ch; micLive = tx; sampleAccum.removeAll()
    if !tx { inFlightUntil.removeAll() }
    if !ch.isEmpty {
      AVAudioSession.sharedInstance().requestRecordPermission { [weak self] granted in
        if granted { self?.ensureAudioEngineRunning() }
      }
    }
    resolver(true)
  }

  @objc func startLoopbackTest(_ enabled: Bool, resolve resolver: RCTPromiseResolveBlock, reject rejecter: RCTPromiseRejectBlock) {
    loopbackActive = enabled; if enabled { ensureAudioEngineRunning() }; resolver(true)
  }
  @objc func stopMeshNode(_ resolver: RCTPromiseResolveBlock, reject rejecter: RCTPromiseRejectBlock) {
    running = false; micLive = false; loopbackActive = false; tearDown(); peers.removeAll(); emitPeers(); resolver(true)
  }
}

