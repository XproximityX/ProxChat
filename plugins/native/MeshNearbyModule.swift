import Foundation
import CoreBluetooth
import AVFoundation
import Darwin
import React
import NetworkExtension

@objc(MeshNearbyModule)
class MeshNearbyModule: RCTEventEmitter, CBCentralManagerDelegate,
                        CBPeripheralManagerDelegate, CBPeripheralDelegate {

  private var joinedWifiSsid: String = ""
  private let serviceUUID = CBUUID(string: "7B4A0001-574F-524B-4241-4E4400000001")
  private let charUUID    = CBUUID(string: "7B4A0002-574F-524B-4241-4E4400000002")
  private let udpPort: UInt16 = 45123
  private let maxTTL: UInt8 = 5

  private let indexTable = [-1,-1,-1,-1,2,4,6,8,-1,-1,-1,-1,2,4,6,8]
  private let stepTable = [7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767]

  struct PeerInfo {
    var name: String; var role: String; var gwHops: Int; var reportedParent: String
    var rssi: Int; var udpIp: String?; var udpPort: UInt16; var bleId: UUID?; var ts: TimeInterval
  }

  private var encPred = 0; private var encIndex = 0
  private var sampleAccum: [Int16] = []; private var jitterCount = 0

  private func resetCodec() { encPred = 0; encIndex = 0; sampleAccum.removeAll(); jitterCount = 0 }

  private func encodeFramedAdpcm(_ samples: [Int16]) -> Data {
    let hdrPred = encPred; let hdrIdx = encIndex
    var out = Data(capacity: 3 + (samples.count / 2))
    out.append(UInt8((hdrPred >> 8) & 0xFF))
    out.append(UInt8(hdrPred & 0xFF))
    out.append(UInt8(hdrIdx))
    var i = 0
    while i < samples.count {
      let n1 = encodeSample(Int(samples[i]))
      let n2 = (i + 1 < samples.count) ? encodeSample(Int(samples[i + 1])) : 0
      out.append(UInt8((n2 << 4) | (n1 & 0x0F)))
      i += 2
    }
    return out
  }

  private func encodeSample(_ sample: Int) -> Int {
    var diff = sample - encPred; var sign = 0
    if diff < 0 { sign = 8; diff = -diff }
    let step = stepTable[encIndex]
    var nib = 0; var rem = diff
    if rem >= step        { nib |= 4; rem -= step }
    if rem >= (step >> 1) { nib |= 2; rem -= (step >> 1) }
    if rem >= (step >> 2) { nib |= 1 }
    var vpdiff = step >> 3
    if (nib & 4) != 0 { vpdiff += step }
    if (nib & 2) != 0 { vpdiff += (step >> 1) }
    if (nib & 1) != 0 { vpdiff += (step >> 2) }
    encPred  = max(-32768, min(32767, sign != 0 ? encPred - vpdiff : encPred + vpdiff))
    encIndex = max(0, min(88, encIndex + indexTable[nib | sign]))
    return nib | sign
  }

  private func decodeFramedAdpcm(_ data: Data) -> [Int16] {
    if data.count <= 3 { return [] }
    let bytes = [UInt8](data)
    var pred = (Int(bytes.first ?? 0) << 8) | Int(bytes.dropFirst().first ?? 0)
    if pred >= 32768 { pred -= 65536 }
    var idx = max(0, min(88, Int(bytes.dropFirst(2).first ?? 0)))
    var out: [Int16] = []; out.reserveCapacity((bytes.count - 3) * 2)
    for i in 3..<bytes.count {
      let b = bytes[i]
      for n in 0...1 {
        let code = n == 0 ? Int(b & 0x0F) : Int((b >> 4) & 0x0F)
        let step = stepTable[idx]; var vpdiff = step >> 3
        if (code & 4) != 0 { vpdiff += step }
        if (code & 2) != 0 { vpdiff += step >> 1 }
        if (code & 1) != 0 { vpdiff += step >> 2 }
        pred = max(-32768, min(32767, (code & 8) != 0 ? pred - vpdiff : pred + vpdiff))
        idx = max(0, min(88, idx + indexTable[code]))
        out.append(Int16(pred))
      }
    }
    return out
  }
  private let bleQueue = DispatchQueue(label: "com.workband.ble", qos: .userInteractive)
  private var central: CBCentralManager?
  private var peripheralMgr: CBPeripheralManager?
  private var localChar: CBMutableCharacteristic?
  private var serviceAdded = false
  private var pendingNotifyPacket: Data?
  private var discoveredPeripherals: [UUID: CBPeripheral] = [:]
  private var peripheralChars: [UUID: CBCharacteristic] = [:]
  private var peripheralRssi: [UUID: Int] = [:]
  private var subscribedCentrals: [CBCentral] = []
  private var udpFd: Int32 = -1
  private var udpReadSource: DispatchSourceRead?

  private var engine: AVAudioEngine?
  private var playerNode: AVAudioPlayerNode?
  private let pcmFormat = AVAudioFormat(commonFormat: .pcmFormatInt16,
                                        sampleRate: 8000, channels: 1, interleaved: true)!
  private var running = false; private var micLive = false; private var loopbackActive = false
  private var shouldAdvertise = true; private var shouldDiscover = true
  private var endpointName = ""; private var activeChannel = ""
  private var myGwHops = 255; private var myBestParent = ""
  private var peers: [String: PeerInfo] = [:]
  private var seenIds: [UInt32] = []
  private var helloTimer: Timer?

  override static func requiresMainQueueSetup() -> Bool { return false }
  override func supportedEvents() -> [String]! { return ["MeshPeersChanged"] }

  private func getLocalLanIpv4Bytes() -> [UInt8] {
    var ifaddr: UnsafeMutablePointer<ifaddrs>?
    guard getifaddrs(&ifaddr) == 0, let first = ifaddr else { return [0,0,0,0] }
    defer { freeifaddrs(ifaddr) }
    var ptr: UnsafeMutablePointer<ifaddrs>? = first
    while let cur = ptr {
      let flags = Int32(cur.pointee.ifa_flags)
      if (flags & IFF_UP) != 0 && (flags & IFF_LOOPBACK) == 0,
         let addr = cur.pointee.ifa_addr, addr.pointee.sa_family == UInt8(AF_INET) {
        let name = String(cString: cur.pointee.ifa_name)
        if name.hasPrefix("en") || name.hasPrefix("bridge") {
          var sin = addr.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
          let ip = UInt32(bigEndian: sin.sin_addr.s_addr)
          return [UInt8((ip >> 24) & 0xFF), UInt8((ip >> 16) & 0xFF), UInt8((ip >> 8) & 0xFF), UInt8(ip & 0xFF)]
        }
      }
      ptr = cur.pointee.ifa_next
    }
    return [0,0,0,0]
  }

  private func recomputeRoute() {
    if endpointName.hasPrefix("GW:") { myGwHops = 0; myBestParent = endpointName; return }
    let now = Date().timeIntervalSince1970
    var bestHop = 255; var bestScore = Int.min; var chosen = ""
    for (name, p) in peers {
      if (now - p.ts) > 12.0 || p.reportedParent == endpointName || p.gwHops >= 254 { continue }
      let candHop = p.gwHops + 1
      let score = (p.udpIp != nil ? 1000 : 0) + p.rssi + (name == myBestParent ? 15 : 0)
      if candHop < bestHop || (candHop == bestHop && score > bestScore) {
        bestHop = candHop; bestScore = score; chosen = name
      }
    }
    myGwHops = bestHop; myBestParent = chosen
  }

  private func markSeen(_ pid: UInt32) -> Bool {
    if seenIds.contains(pid) { return false }
    seenIds.append(pid)
    if seenIds.count > 256 { seenIds.removeFirst() }
    return true
  }

  private func emitPeers() {
    recomputeRoute()
    let now = Date().timeIntervalSince1970; var list: [[String: Any]] = []
    for (id, info) in peers where (now - info.ts) < 12.0 {
      list.append(["id": id, "name": info.name, "role": info.role,
                   "gwHops": info.gwHops, "transport": info.udpIp != nil ? "udp" : "ble"])
    }
    sendEvent(withName: "MeshPeersChanged", body: ["peers": list])
  }

  private func buildHelloPayload() -> Data {
    let ip = getLocalLanIpv4Bytes()
    let pb = Data(myBestParent.utf8.prefix(24))
    var d = Data(ip); var bePort = udpPort.bigEndian
    d.append(Data(bytes: &bePort, count: 2)); d.append(pb)
    return d
  }

  private func buildPacket(type: UInt8, ttl: UInt8, pid: UInt32, isGw: Bool,
                           sender: String, ch: String, body: Data) -> Data {
    recomputeRoute()
    let sData = Data(sender.utf8.prefix(24)); let cData = Data(ch.utf8.prefix(24))
    let ip = getLocalLanIpv4Bytes()
    let flags: UInt8 = (isGw ? 1 : 0) | (ip.contains { $0 != 0 } ? 2 : 0)
    var pkt = Data()
    pkt.append(type); pkt.append(ttl)
    var bePid = pid.bigEndian; pkt.append(Data(bytes: &bePid, count: 4))
    pkt.append(flags); pkt.append(UInt8(max(0, min(255, myGwHops))))
    pkt.append(UInt8(sData.count)); pkt.append(sData)
    pkt.append(UInt8(cData.count)); pkt.append(cData); pkt.append(body)
    return pkt
  }

  private func sendUdp(_ packet: Data, ip: String, port: UInt16) {
    guard udpFd >= 0, port > 0 else { return }
    var addr = sockaddr_in()
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET); addr.sin_port = port.bigEndian
    guard inet_pton(AF_INET, ip, &addr.sin_addr) == 1 else { return }
    packet.withUnsafeBytes { rawBuf in
      guard let base = rawBuf.baseAddress else { return }
      withUnsafePointer(to: &addr) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
          _ = sendto(udpFd, base, packet.count, 0, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
        }
      }
    }
  }

  private func floodPacket(_ packet: Data, excludeId: UUID? = nil) {
    let bytes = [UInt8](packet); let now = Date().timeIntervalSince1970
    let isUpstreamVoice = (bytes.first == 0x02) && !endpointName.hasPrefix("GW:") && !myBestParent.isEmpty
    var sentBleIds = Set<UUID>(); var sentOverUdp = false
    for (name, p) in peers where (now - p.ts) < 12.0 {
      if let bid = p.bleId, bid == excludeId { continue }
      if isUpstreamVoice && name != myBestParent { continue }
      if let ip = p.udpIp, p.udpPort > 0 { sendUdp(packet, ip: ip, port: p.udpPort); sentOverUdp = true; continue }
      if let bid = p.bleId, let ch = peripheralChars[bid], let periph = discoveredPeripherals[bid], periph.state == .connected {
        periph.writeValue(packet, for: ch, type: .withoutResponse); sentBleIds.insert(bid)
      }
    }
    if !isUpstreamVoice || !sentOverUdp {
      if let char = localChar, let pm = peripheralMgr, !subscribedCentrals.isEmpty {
        let sent = pm.updateValue(packet, for: char, onSubscribedCentrals: nil)
        if !sent { pendingNotifyPacket = packet }
      }
      for (uuid, p) in discoveredPeripherals where uuid != excludeId && !sentBleIds.contains(uuid) {
        if let ch = peripheralChars[uuid], p.state == .connected { p.writeValue(packet, for: ch, type: .withoutResponse) }
      }
    }
  }
  func peripheralManagerDidUpdateState(_ peripheral: CBPeripheralManager) {
    guard peripheral.state == .poweredOn, running, !serviceAdded else { return }
    serviceAdded = true; peripheral.removeAllServices()
    let char = CBMutableCharacteristic(type: charUUID,
                                       properties: [.writeWithoutResponse, .notify],
                                       value: nil, permissions: [.writeable])
    let svc = CBMutableService(type: serviceUUID, primary: true)
    svc.characteristics = [char]; localChar = char; peripheral.add(svc)
  }

  func peripheralManager(_ peripheral: CBPeripheralManager, didAdd service: CBService, error: Error?) {
    if error == nil && running && shouldAdvertise {
      self.emitPeers(); peripheral.startAdvertising([CBAdvertisementDataServiceUUIDsKey: [serviceUUID],
                                   CBAdvertisementDataLocalNameKey: endpointName])
    }
  }

  func peripheralManager(_ peripheral: CBPeripheralManager, central: CBCentral,
                         didSubscribeTo characteristic: CBCharacteristic) {
    if !subscribedCentrals.contains(where: { $0.identifier == central.identifier }) {
      subscribedCentrals.append(central)
    }
    sendHelloNow()
  }

  func peripheralManager(_ peripheral: CBPeripheralManager, central: CBCentral,
                         didUnsubscribeFrom characteristic: CBCharacteristic) {
    subscribedCentrals.removeAll { $0.identifier == central.identifier }
  }

  func peripheralManager(_ peripheral: CBPeripheralManager, didReceiveWrite requests: [CBATTRequest]) {
    for req in requests {
      if let val = req.value { handleIncomingPacket(val, sourceId: nil) }
      if req.characteristic.properties.contains(.write) { peripheral.respond(to: req, withResult: .success) }
    }
  }

  func peripheralManagerIsReady(toUpdateSubscribers peripheral: CBPeripheralManager) {
    guard let pkt = pendingNotifyPacket, let char = localChar else { return }
    pendingNotifyPacket = nil
    _ = peripheral.updateValue(pkt, for: char, onSubscribedCentrals: nil)
  }

  private func handleIncomingPacket(_ data: Data, sourceId: UUID?) {
    if data.count < 10 { return }
    let bytes = [UInt8](data)
    let type = bytes.first ?? 0; let ttl = bytes.dropFirst(1).first ?? 0
    let pid: UInt32 = UInt32(bytes.dropFirst(2).first ?? 0) << 24 | UInt32(bytes.dropFirst(3).first ?? 0) << 16 | UInt32(bytes.dropFirst(4).first ?? 0) << 8 | UInt32(bytes.dropFirst(5).first ?? 0)
    let flags = bytes.dropFirst(6).first ?? 0; let gwHops = Int(bytes.dropFirst(7).first ?? 255); let sLen = Int(bytes.dropFirst(8).first ?? 0)
    if data.count < 10 + sLen { return }
    let sender = String(bytes: Array(bytes[9..<(9 + sLen)]), encoding: .utf8) ?? ""
    let cLen = Int(bytes[9 + sLen]); let hdr = 10 + sLen + cLen
    if data.count < hdr { return }
    let ch = String(bytes: Array(bytes[(10 + sLen)..<(10 + sLen + cLen)]), encoding: .utf8) ?? ""
    if !markSeen(pid) { return }

    if !sender.isEmpty && sender != endpointName {
      let role = ((flags & 1) != 0 || sender.hasPrefix("GW:")) ? "gateway" : "peer"
      var peerIp: String? = nil; var peerPort: UInt16 = 0; var repParent = ""
      if type == 0x01 && data.count >= hdr + 6 {
        let b0 = bytes[hdr]; let b1 = bytes[hdr + 1]; let b2 = bytes[hdr + 2]; let b3 = bytes[hdr + 3]
        peerPort = (UInt16(bytes[hdr + 4]) << 8) | UInt16(bytes[hdr + 5])
        if b0 != 0 || b1 != 0 || b2 != 0 || b3 != 0 { peerIp = "\(b0).\(b1).\(b2).\(b3)" }
        if data.count > hdr + 6 {
          let meta = String(bytes: Array(bytes[(hdr + 6)..<data.count]), encoding: .utf8) ?? ""
          let lines = meta.components(separatedBy: "\n")
          repParent = lines.first ?? ""
          if let wifiLine = lines.first(where: { $0.hasPrefix("WIFI:") }) {
            let parts = wifiLine.dropFirst(5).components(separatedBy: "\t")
            if parts.count == 2 && !parts[0].isEmpty && parts[0] != self.joinedWifiSsid {
              let ssid = parts[0]; let pass = parts[1]
              self.joinedWifiSsid = ssid
              let cfg = NEHotspotConfiguration(ssid: ssid, passphrase: pass, isWEP: false)
              cfg.joinOnce = true
              NEHotspotConfigurationManager.shared.apply(cfg) { err in
                if err != nil { self.joinedWifiSsid = "" }
              }
            }
          }
        }
      }
      let existing = peers[sender]
      let bid = sourceId ?? existing?.bleId
      let rssi = (bid != nil ? peripheralRssi[bid!] : nil) ?? existing?.rssi ?? -65
      peers[sender] = PeerInfo(
        name: sender, role: role, gwHops: gwHops,
        reportedParent: type == 0x01 ? repParent : (existing?.reportedParent ?? ""),
        rssi: rssi, udpIp: type == 0x01 ? peerIp : existing?.udpIp,
        udpPort: type == 0x01 ? peerPort : (existing?.udpPort ?? 0),
        bleId: bid, ts: Date().timeIntervalSince1970
      )
      emitPeers()
    }
    if type == 0x02 && sender != endpointName &&
       ch.caseInsensitiveCompare(activeChannel) == .orderedSame && data.count > hdr {
      let pcmSamples = decodeFramedAdpcm(data.subdata(in: hdr..<data.count))
      let frames = AVAudioFrameCount(pcmSamples.count)
      if frames > 0, let buf = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: frames),
         let dst = buf.int16ChannelData {
        buf.frameLength = frames
        pcmSamples.withUnsafeBufferPointer { if let base = $0.baseAddress { dst.pointee.update(from: base, count: Int(frames)) } }
        if let eng = engine, !eng.isRunning {
          try? AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .default, options: [.mixWithOthers, .defaultToSpeaker, .allowBluetooth])
          try? AVAudioSession.sharedInstance().setActive(true)
          try? eng.start()
        }
        playerNode?.scheduleBuffer(buf, completionHandler: nil)
        if !(playerNode?.isPlaying ?? false) { playerNode?.play() }
      }
    }
    if ttl > 1 { var rel = Data(bytes); rel.replaceSubrange(1..<2, with: [ttl - 1]); floodPacket(rel, excludeId: sourceId) }
  }
  private func sendHelloNow() {
    guard running else { return }
    let pid = UInt32.random(in: 1...UInt32.max); _ = markSeen(pid)
    floodPacket(buildPacket(type: 0x01, ttl: maxTTL, pid: pid, isGw: endpointName.hasPrefix("GW:"),
                            sender: endpointName, ch: activeChannel, body: buildHelloPayload()))
  }

  func centralManagerDidUpdateState(_ central: CBCentralManager) {
    if central.state == .poweredOn && running && shouldDiscover {
      self.emitPeers(); central.scanForPeripherals(withServices: [serviceUUID], options: [CBCentralManagerScanOptionAllowDuplicatesKey: true])
    }
  }
  func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral, advertisementData: [String: Any], rssi RSSI: NSNumber) {
    peripheralRssi[peripheral.identifier] = RSSI.intValue
    let existing = discoveredPeripherals[peripheral.identifier]
    if existing == nil || existing?.state == .disconnected {
      discoveredPeripherals[peripheral.identifier] = peripheral; peripheral.delegate = self; central.connect(peripheral, options: nil)
    }
  }
  func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) { peripheral.discoverServices([serviceUUID]) }
  func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
    discoveredPeripherals.removeValue(forKey: peripheral.identifier); peripheralChars.removeValue(forKey: peripheral.identifier)
    if running && shouldDiscover {
      self.emitPeers(); central.scanForPeripherals(withServices: [serviceUUID], options: [CBCentralManagerScanOptionAllowDuplicatesKey: true])
    }
  }
  func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
    for s in (peripheral.services ?? []) where s.uuid == serviceUUID { peripheral.discoverCharacteristics([charUUID], for: s) }
  }
  func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
    for c in (service.characteristics ?? []) where c.uuid == charUUID {
      peripheralChars[peripheral.identifier] = c; peripheral.setNotifyValue(true, for: c); sendHelloNow()
    }
  }
  func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) { if characteristic.isNotifying { sendHelloNow() } }
  func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) { if let data = characteristic.value { handleIncomingPacket(data, sourceId: peripheral.identifier) } }

  private func setupUdpSocket() {
    let fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP); guard fd >= 0 else { return }
    var yes: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))
    setsockopt(fd, SOL_SOCKET, SO_REUSEPORT, &yes, socklen_t(MemoryLayout<Int32>.size))
    var addr = sockaddr_in(); addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET); addr.sin_port = udpPort.bigEndian; addr.sin_addr = in_addr(s_addr: INADDR_ANY)
    let res = withUnsafePointer(to: &addr) { $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in bind(fd, sa, socklen_t(MemoryLayout<sockaddr_in>.size)) } }
    if res != 0 { close(fd); return }
    udpFd = fd
    let src = DispatchSource.makeReadSource(fileDescriptor: fd, queue: bleQueue)
    src.setEventHandler { [weak self] in
      guard let self = self, self.udpFd >= 0 else { return }
      var buf = [UInt8](repeating: 0, count: 1024); let n = recv(self.udpFd, &buf, buf.count, 0)
      if n > 0 { self.handleIncomingPacket(Data(buf[0..<n]), sourceId: nil) }
    }
    src.setCancelHandler { close(fd) }; src.resume(); udpReadSource = src
  }

  private func tearDown() {
    DispatchQueue.main.async { self.helloTimer?.invalidate(); self.helloTimer = nil }
    udpReadSource?.cancel(); udpReadSource = nil; udpFd = -1
    if central?.state == .poweredOn { central?.stopScan() }
    for (_, p) in discoveredPeripherals { central?.cancelPeripheralConnection(p) }
    discoveredPeripherals.removeAll(); peripheralChars.removeAll(); peripheralRssi.removeAll(); central = nil
    if peripheralMgr?.state == .poweredOn { peripheralMgr?.stopAdvertising() }
    peripheralMgr?.removeAllServices(); peripheralMgr = nil; localChar = nil; serviceAdded = false
    subscribedCentrals.removeAll(); pendingNotifyPacket = nil
    engine?.inputNode.removeTap(onBus: 0); playerNode?.stop(); engine?.stop(); engine = nil; playerNode = nil
  }

  @objc func startMeshNode(_ name: String, advertise: Bool, discover: Bool, resolve resolver: RCTPromiseResolveBlock, reject rejecter: RCTPromiseRejectBlock) {
    if running { if name == endpointName { resolver(true); return }; running = false; tearDown() }
    endpointName = name; shouldAdvertise = advertise; shouldDiscover = discover
    running = true; peers.removeAll(); seenIds.removeAll(); resetCodec()
    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth]); try? session.setActive(true)
    setupUdpSocket()
    central = CBCentralManager(delegate: self, queue: bleQueue); peripheralMgr = CBPeripheralManager(delegate: self, queue: bleQueue)
    let eng = AVAudioEngine(); let player = AVAudioPlayerNode()
    eng.attach(player); eng.connect(player, to: eng.mainMixerNode, format: pcmFormat)
    let input = eng.inputNode; let hwFormat = input.outputFormat(forBus: 0)
    if hwFormat.sampleRate > 0, hwFormat.channelCount > 0, let converter = AVAudioConverter(from: hwFormat, to: pcmFormat) {
      input.installTap(onBus: 0, bufferSize: 2048, format: hwFormat) { [weak self] buffer, _ in
        guard let self = self, self.running, (self.micLive || self.loopbackActive), (!self.activeChannel.isEmpty || self.loopbackActive) else { return }
        let frameCap = AVAudioFrameCount(Double(buffer.frameLength) * (8000.0 / hwFormat.sampleRate)) + 1
        guard let outBuf = AVAudioPCMBuffer(pcmFormat: self.pcmFormat, frameCapacity: frameCap) else { return }
        var err: NSError?; converter.convert(to: outBuf, error: &err) { _, s in s.pointee = .haveData; return buffer }
        guard let chData = outBuf.int16ChannelData, outBuf.frameLength > 0 else { return }
        if self.loopbackActive { self.playerNode?.scheduleBuffer(outBuf, completionHandler: nil) }
        else {
          let ptr = UnsafeBufferPointer(start: chData.pointee, count: Int(outBuf.frameLength))
          self.sampleAccum.append(contentsOf: ptr)
          while self.sampleAccum.count >= 320 {
            let chunk = Array(self.sampleAccum.prefix(320)); self.sampleAccum.removeFirst(320)
            let pid = UInt32.random(in: 1...UInt32.max); _ = self.markSeen(pid)
            self.floodPacket(self.buildPacket(type: 0x02, ttl: self.maxTTL, pid: pid, isGw: self.endpointName.hasPrefix("GW:"),
                                              sender: self.endpointName, ch: self.activeChannel, body: self.encodeFramedAdpcm(chunk)))
          }
        }
      }
    }
    try? AVAudioSession.sharedInstance().setCategory(.playAndRecord, mode: .default, options: [.mixWithOthers, .defaultToSpeaker, .allowBluetooth])
    try? AVAudioSession.sharedInstance().setActive(true)
    try? eng.start(); player.play(); engine = eng; playerNode = player
    DispatchQueue.main.async {
      self.helloTimer?.invalidate()
      self.helloTimer = Timer.scheduledTimer(withTimeInterval: 2.5, repeats: true) { [weak self] _ in
        guard let self = self, self.running else { return }
        let pid = UInt32.random(in: 1...UInt32.max); _ = self.markSeen(pid)
        self.floodPacket(self.buildPacket(type: 0x01, ttl: self.maxTTL, pid: pid, isGw: self.endpointName.hasPrefix("GW:"),
                                          sender: self.endpointName, ch: self.activeChannel, body: self.buildHelloPayload()))
        self.emitPeers()
      }
    }
    resolver(true)
  }

  @objc func setActiveMeshChannel(_ channel: String, live canTransmit: Bool, resolve resolver: RCTPromiseResolveBlock, reject rejecter: RCTPromiseRejectBlock) {
    activeChannel = channel; micLive = canTransmit; resolver(true)
  }
  @objc func startLoopbackTest(_ enabled: Bool, resolve resolver: RCTPromiseResolveBlock, reject rejecter: RCTPromiseRejectBlock) {
    loopbackActive = enabled; resolver(true)
  }
  @objc func stopMeshNode(_ resolver: RCTPromiseResolveBlock, reject rejecter: RCTPromiseRejectBlock) {
    running = false; micLive = false; loopbackActive = false; tearDown(); peers.removeAll(); emitPeers(); resolver(true)
  }
}