import Foundation
import CoreBluetooth
import AVFoundation
import React

@objc(MeshNearbyModule)
class MeshNearbyModule: RCTEventEmitter, CBCentralManagerDelegate, CBPeripheralDelegate, CBPeripheralManagerDelegate {
  private let serviceUUID = CBUUID(string: "7B4A0001-574F-524B-4241-4E4400000001")
  private let charUUID = CBUUID(string: "7B4A0002-574F-524B-4241-4E4400000002")
  private let maxTTL: UInt8 = 5
  private let indexTable: [Int] = [-1, -1, -1, -1, 2, 4, 6, 8, -1, -1, -1, -1, 2, 4, 6, 8]
  private let stepTable: [Int] = "7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767".split(separator: ",").compactMap { Int($0) }
  private var encPred = 0; private var encIndex = 0; private var decPred = 0; private var decIndex = 0

  private func encodeAdpcm(_ samples: [Int16]) -> Data {
    var out = Data(capacity: samples.count / 2)
    var i = 0
    while i < samples.count {
      let n1 = encodeSample(Int(samples.dropFirst(i).first ?? 0))
      let n2 = (i + 1 < samples.count) ? encodeSample(Int(samples.dropFirst(i + 1).first ?? 0)) : 0
      out.append(UInt8((n2 << 4) | (n1 & 0x0F)))
      i += 2
    }
    return out
  }

  private func encodeSample(_ sample: Int) -> Int {
    var diff = sample - encPred; var sign = 0
    if diff < 0 { sign = 8; diff = -diff }
    var step = stepTable.dropFirst(encIndex).first ?? 7; var nibble = 0
    if diff >= step { nibble |= 4; diff -= step }; step >>= 1
    if diff >= step { nibble |= 2; diff -= step }; step >>= 1
    if diff >= step { nibble |= 1 }
    let baseStep = stepTable.dropFirst(encIndex).first ?? 7
    var vpdiff = baseStep >> 3
    if (nibble & 4) != 0 { vpdiff += baseStep }
    if (nibble & 2) != 0 { vpdiff += baseStep >> 1 }
    if (nibble & 1) != 0 { vpdiff += baseStep >> 2 }
    encPred = max(-32768, min(32767, sign != 0 ? encPred - vpdiff : encPred + vpdiff))
    encIndex = max(0, min(88, encIndex + (indexTable.dropFirst(nibble | sign).first ?? 0)))
    return nibble | sign
  }

  private func decodeAdpcm(_ bytes: Data) -> [Int16] {
    var out = [Int16](); out.reserveCapacity(bytes.count * 2)
    for b in bytes {
      out.append(Int16(decodeNibble(Int(b & 0x0F))))
      out.append(Int16(decodeNibble(Int((b >> 4) & 0x0F))))
    }
    return out
  }

  private func decodeNibble(_ code: Int) -> Int {
    let step = stepTable.dropFirst(decIndex).first ?? 7
    var vpdiff = step >> 3
    if (code & 4) != 0 { vpdiff += step }
    if (code & 2) != 0 { vpdiff += step >> 1 }
    if (code & 1) != 0 { vpdiff += step >> 2 }
    decPred = max(-32768, min(32767, (code & 8) != 0 ? decPred - vpdiff : decPred + vpdiff))
    decIndex = max(0, min(88, decIndex + (indexTable.dropFirst(code).first ?? 0)))
    return decPred
  }
  private var central: CBCentralManager?
  private var peripheralMgr: CBPeripheralManager?
  private var localChar: CBMutableCharacteristic?
  private var discoveredPeripherals: [UUID: CBPeripheral] = [:]
  private var peripheralChars: [UUID: CBCharacteristic] = [:]
  private var subscribedCentrals: [CBCentral] = []
  private var engine: AVAudioEngine?
  private var playerNode: AVAudioPlayerNode?
  private let pcmFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!
  private var running = false; private var micLive = false; private var loopbackActive = false
  private var shouldAdvertise = true; private var shouldDiscover = true
  private var endpointName = ""; private var activeChannel = ""
  private var peers: [String: (name: String, role: String, ts: TimeInterval)] = [:]
  private var seenIds: [UInt32] = []
  private var helloTimer: Timer?

  override static func requiresMainQueueSetup() -> Bool { return false }
  override func supportedEvents() -> [String]! { return ["MeshPeersChanged"] }

  private func markSeen(_ pid: UInt32) -> Bool {
    if seenIds.contains(pid) { return false }
    seenIds.append(pid)
    if seenIds.count > 256 { seenIds.removeFirst() }
    return true
  }

  private func emitPeers() {
    let now = Date().timeIntervalSince1970
    var list: [[String: String]] = []
    for (id, info) in peers where (now - info.ts) < 12.0 {
      list.append(["id": id, "name": info.name, "role": info.role])
    }
    sendEvent(withName: "MeshPeersChanged", body: ["peers": list])
  }

  private func buildPacket(type: UInt8, ttl: UInt8, pid: UInt32, isGw: Bool, sender: String, ch: String, audio: Data) -> Data {
    let sData = Data(sender.utf8.prefix(24)); let cData = Data(ch.utf8.prefix(24))
    var pkt = Data(); pkt.append(type); pkt.append(ttl)
    var bePid = pid.bigEndian; pkt.append(Data(bytes: &bePid, count: 4))
    pkt.append(isGw ? 1 : 0); pkt.append(UInt8(sData.count)); pkt.append(sData)
    pkt.append(UInt8(cData.count)); pkt.append(cData); pkt.append(audio)
    return pkt
  }

  private func floodPacket(_ packet: Data, excludeId: UUID? = nil) {
    if let char = localChar, let pm = peripheralMgr, !subscribedCentrals.isEmpty {
      pm.updateValue(packet, for: char, onSubscribedCentrals: nil)
    }
    for (uuid, p) in discoveredPeripherals where uuid != excludeId {
      if let ch = peripheralChars[uuid], p.state == .connected {
        p.writeValue(packet, for: ch, type: .withoutResponse)
      }
    }
  }
  private func handleIncomingPacket(_ data: Data, sourceId: UUID?) {
    if data.count < 9 { return }
    let bytes = [UInt8](data)
    let type = bytes.first ?? 0; let ttl = bytes.dropFirst(1).first ?? 0
    let pb = Array(bytes.dropFirst(2).prefix(4))
    let p0 = UInt32(pb.first ?? 0) << 24
    let p1 = UInt32(pb.dropFirst(1).first ?? 0) << 16
    let p2 = UInt32(pb.dropFirst(2).first ?? 0) << 8
    let p3 = UInt32(pb.dropFirst(3).first ?? 0)
    let pid: UInt32 = p0 | p1 | p2 | p3
    let flags = bytes.dropFirst(6).first ?? 0
    let sLen = Int(bytes.dropFirst(7).first ?? 0)
    if data.count < 9 + sLen { return }
    let sender = String(bytes: bytes.dropFirst(8).prefix(sLen), encoding: .utf8) ?? ""
    let cLen = Int(bytes.dropFirst(8 + sLen).first ?? 0)
    let hdr = 9 + sLen + cLen
    if data.count < hdr { return }
    let ch = String(bytes: bytes.dropFirst(9 + sLen).prefix(cLen), encoding: .utf8) ?? ""
    if !markSeen(pid) { return }
    if !sender.isEmpty && sender != endpointName {
      let role = ((flags & 1) != 0 || sender.hasPrefix("GW:")) ? "gateway" : "peer"
      peers[sender] = (sender, role, Date().timeIntervalSince1970)
      emitPeers()
    }
    if type == 0x02 && sender != endpointName && ch.caseInsensitiveCompare(activeChannel) == .orderedSame && data.count > hdr {
      let pcmSamples = decodeAdpcm(data.subdata(in: hdr..<data.count))
      let frames = AVAudioFrameCount(pcmSamples.count)
      if frames > 0, let buf = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: frames), let dst = buf.int16ChannelData {
        buf.frameLength = frames
        pcmSamples.withUnsafeBufferPointer { if let base = $0.baseAddress { dst.pointee.update(from: base, count: Int(frames)) } }
        playerNode?.scheduleBuffer(buf, completionHandler: nil)
      }
    }
    if ttl > 1 {
      var rel = bytes; rel.replaceSubrange(1...1, with: [ttl - 1])
      floodPacket(Data(rel), excludeId: sourceId)
    }
  }

  private func sendHelloNow() {
    guard running else { return }
    let pid = UInt32.random(in: 1...UInt32.max); _ = markSeen(pid)
    floodPacket(buildPacket(type: 0x01, ttl: maxTTL, pid: pid, isGw: endpointName.hasPrefix("GW:"), sender: endpointName, ch: activeChannel, audio: Data()))
  }
  func centralManagerDidUpdateState(_ central: CBCentralManager) {
    if central.state == .poweredOn && running && shouldDiscover { central.scanForPeripherals(withServices: [serviceUUID], options: [CBCentralManagerScanOptionAllowDuplicatesKey: true]) }
  }
  func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral, advertisementData: [String : Any], rssi RSSI: NSNumber) {
    let existing = discoveredPeripherals[peripheral.identifier]
    if existing == nil || existing?.state == .disconnected { discoveredPeripherals[peripheral.identifier] = peripheral; peripheral.delegate = self; central.connect(peripheral, options: nil) }
  }
  func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) { peripheral.discoverServices([serviceUUID]) }
  func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
    discoveredPeripherals.removeValue(forKey: peripheral.identifier); peripheralChars.removeValue(forKey: peripheral.identifier)
    if running && shouldDiscover { central.scanForPeripherals(withServices: [serviceUUID], options: [CBCentralManagerScanOptionAllowDuplicatesKey: true]) }
  }
  func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
    for s in (peripheral.services ?? []) where s.uuid == serviceUUID { peripheral.discoverCharacteristics([charUUID], for: s) }
  }
  func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
    for c in (service.characteristics ?? []) where c.uuid == charUUID { peripheralChars[peripheral.identifier] = c; peripheral.setNotifyValue(true, for: c); sendHelloNow() }
  }
  func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) { if characteristic.isNotifying { sendHelloNow() } }
  func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) { if let data = characteristic.value { handleIncomingPacket(data, sourceId: peripheral.identifier) } }
  func peripheralManagerDidUpdateState(_ peripheral: CBPeripheralManager) {
    if peripheral.state == .poweredOn && running {
      peripheral.removeAllServices()
      let char = CBMutableCharacteristic(type: charUUID, properties: [.writeWithoutResponse, .notify], value: nil, permissions: [.writeable])
      let svc = CBMutableService(type: serviceUUID, primary: true); svc.characteristics = [char]; localChar = char
      peripheral.add(svc)
    }
  }
  func peripheralManager(_ peripheral: CBPeripheralManager, didAdd service: CBService, error: Error?) {
    if error == nil && running && shouldAdvertise { peripheral.startAdvertising([CBAdvertisementDataServiceUUIDsKey: [serviceUUID], CBAdvertisementDataLocalNameKey: "WorkBand"]) }
  }
  func peripheralManager(_ peripheral: CBPeripheralManager, central: CBCentral, didSubscribeTo characteristic: CBCharacteristic) {
    if !subscribedCentrals.contains(where: { $0.identifier == central.identifier }) { subscribedCentrals.append(central) }
    sendHelloNow()
  }

  func peripheralManager(_ peripheral: CBPeripheralManager, central: CBCentral, didUnsubscribeFrom characteristic: CBCharacteristic) {
    subscribedCentrals.removeAll { $0.identifier == central.identifier }
  }
  func peripheralManager(_ peripheral: CBPeripheralManager, didReceiveWrite requests: [CBATTRequest]) {
    for req in requests { if let data = req.value { handleIncomingPacket(data, sourceId: nil) }; peripheral.respond(to: req, withResult: .success) }
  }

  @objc func startMeshNode(_ name: String, advertise: Bool, discover: Bool, resolver: RCTPromiseResolveBlock, rejecter: RCTPromiseRejectBlock) {
    endpointName = name; shouldAdvertise = advertise; shouldDiscover = discover
    if running { resolver(true); return }
    running = true; peers.removeAll(); seenIds.removeAll()
    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth])
    try? session.setActive(true)
    central = CBCentralManager(delegate: self, queue: .global(qos: .userInteractive))
    peripheralMgr = CBPeripheralManager(delegate: self, queue: .global(qos: .userInteractive))
    let eng = AVAudioEngine(); let player = AVAudioPlayerNode(); eng.attach(player); eng.connect(player, to: eng.mainMixerNode, format: pcmFormat)
    let input = eng.inputNode; let hwFormat = input.outputFormat(forBus: 0)
    if let converter = AVAudioConverter(from: hwFormat, to: pcmFormat) {
      input.installTap(onBus: 0, bufferSize: 1024, format: hwFormat) { [weak self] buffer, _ in
        guard let self = self, self.running, (self.micLive || self.loopbackActive), (!self.activeChannel.isEmpty || self.loopbackActive) else { return }
        let frameCap = AVAudioFrameCount(Double(buffer.frameLength) * (16000.0 / hwFormat.sampleRate)) + 1
        guard let outBuf = AVAudioPCMBuffer(pcmFormat: self.pcmFormat, frameCapacity: frameCap) else { return }
        var error: NSError?
        converter.convert(to: outBuf, error: &error) { _, outStatus in outStatus.pointee = .haveData; return buffer }
        if let chData = outBuf.int16ChannelData, outBuf.frameLength > 0 {
          if self.loopbackActive { self.playerNode?.scheduleBuffer(outBuf, completionHandler: nil) }
          else {
            let samples = Array(UnsafeBufferPointer(start: chData.pointee, count: Int(outBuf.frameLength)))
            let pid = UInt32.random(in: 1...UInt32.max); _ = self.markSeen(pid)
            self.floodPacket(self.buildPacket(type: 0x02, ttl: self.maxTTL, pid: pid, isGw: self.endpointName.hasPrefix("GW:"), sender: self.endpointName, ch: self.activeChannel, audio: self.encodeAdpcm(samples)))
          }
        }
      }
    }
    try? eng.start(); player.play(); engine = eng; playerNode = player
    DispatchQueue.main.async {
      self.helloTimer?.invalidate()
      self.helloTimer = Timer.scheduledTimer(withTimeInterval: 2.5, repeats: true) { [weak self] _ in
        guard let self = self, self.running else { return }
        let pid = UInt32.random(in: 1...UInt32.max); _ = self.markSeen(pid)
        self.floodPacket(self.buildPacket(type: 0x01, ttl: self.maxTTL, pid: pid, isGw: self.endpointName.hasPrefix("GW:"), sender: self.endpointName, ch: self.activeChannel, audio: Data()))
        self.emitPeers()
      }
    }
    resolver(true)
  }

  @objc func setActiveMeshChannel(_ channel: String, canTransmit: Bool, resolver: RCTPromiseResolveBlock, rejecter: RCTPromiseRejectBlock) { activeChannel = channel; micLive = canTransmit; resolver(true) }
  @objc func startLoopbackTest(_ enabled: Bool, resolver: RCTPromiseResolveBlock, rejecter: RCTPromiseRejectBlock) { loopbackActive = enabled; resolver(true) }
  @objc func stopMeshNode(_ resolver: RCTPromiseResolveBlock, rejecter: RCTPromiseRejectBlock) {
    running = false; micLive = false; loopbackActive = false; helloTimer?.invalidate(); helloTimer = nil
    central?.stopScan(); for (_, p) in discoveredPeripherals { central?.cancelPeripheralConnection(p) }; discoveredPeripherals.removeAll(); peripheralChars.removeAll()
    peripheralMgr?.stopAdvertising(); engine?.inputNode.removeTap(onBus: 0); playerNode?.stop(); engine?.stop(); engine = nil; playerNode = nil; peers.removeAll(); emitPeers(); resolver(true)
  }
}