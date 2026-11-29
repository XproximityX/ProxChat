import Foundation
import AVFoundation
import React

@objc(MeshNearbyModule)
class MeshNearbyModule: RCTEventEmitter {
  private var running = false
  private var loopbackActive = false
  private var endpointName = "P2P:iOS"
  private var activeChannel = ""
  private var micLive = false
  private var sockFd: Int32 = -1
  private var peers: [String: (name: String, ts: TimeInterval)] = [:]
  private let lock = NSLock()
  private var audioEngine: AVAudioEngine?
  private var playerNode: AVAudioPlayerNode?
  private let pcmFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!

  override static func requiresMainQueueSetup() -> Bool { return false }
  override func supportedEvents() -> [String]! { return ["MeshPeersChanged"] }

  private func emitPeers() {
    let now = Date().timeIntervalSince1970
    lock.lock()
    peers = peers.filter { now - $0.value.ts <= 7.0 }
    let list: [[String: Any]] = peers.map { (ip, info) in
      let isGw = info.name.hasPrefix("GW:")
      let clean = info.name.replacingOccurrences(of: "GW:", with: "").replacingOccurrences(of: "P2P:", with: "")
      return ["id": ip, "name": clean, "role": isGw ? "gateway" : "peer", "rssi": -45]
    }
    lock.unlock()
    sendEvent(withName: "MeshPeersChanged", body: ["peers": list])
  }

  private func setupPlayback() {
    if audioEngine != nil { return }
    let engine = AVAudioEngine()
    let player = AVAudioPlayerNode()
    engine.attach(player)
    engine.connect(player, to: engine.mainMixerNode, format: pcmFormat)
    try? engine.start()
    player.play()
    audioEngine = engine
    playerNode = player
  }

  private func playPcm(_ data: Data) {
    setupPlayback()
    let frameCount = UInt32(data.count / 2)
    guard frameCount > 0, let buf = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: frameCount) else { return }
    buf.frameLength = frameCount
    data.withUnsafeBytes { raw in
      if let src = raw.baseAddress, let dst = buf.int16ChannelData?[0] { memcpy(dst, src, Int(frameCount * 2)) }
    }
    playerNode?.scheduleBuffer(buf, completionHandler: nil)
  }
  @objc func startMeshNode(_ name: String, advertise: Bool, discover: Bool, resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    endpointName = name
    if running { resolve(true); return }
    let fd = socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
    guard fd >= 0 else { reject("MESH_ERR", "Socket failed", nil); return }
    var yes: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))
    setsockopt(fd, SOL_SOCKET, SO_BROADCAST, &yes, socklen_t(MemoryLayout<Int32>.size))
    var addr = sockaddr_in()
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = in_port_t(41234).bigEndian
    addr.sin_addr.s_addr = INADDR_ANY.bigEndian
    let bound = withUnsafePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    guard bound == 0 else { close(fd); reject("MESH_ERR", "Bind 41234 failed", nil); return }
    sockFd = fd
    running = true
    setupPlayback()

    DispatchQueue.global(qos: .userInteractive).async { [weak self] in
      var buf = [UInt8](repeating: 0, count: 2048)
      var srcAddr = sockaddr_in()
      var addrLen = socklen_t(MemoryLayout<sockaddr_in>.size)
      while let self = self, self.running {
        let n = withUnsafeMutablePointer(to: &srcAddr) {
          $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { recvfrom(fd, &buf, buf.count, 0, $0, &addrLen) }
        }
        guard n > 0 else { continue }
        let ip = String(cString: inet_ntoa(srcAddr.sin_addr))
        let pkt = Data(bytes: buf, count: n)
        if let str = String(data: pkt, encoding: .utf8), str.hasPrefix("WB_HELLO|") {
          let parts = str.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
          if parts.count >= 2 && parts != self.endpointName {
            self.lock.lock(); self.peers[ip] = (parts, Date().timeIntervalSince1970); self.lock.unlock()
            self.emitPeers()
          }
        } else if let prefixStr = String(data: pkt.prefix(96), encoding: .utf8), prefixStr.hasPrefix("WB_AUDIO|") {
          let parts = prefixStr.split(separator: "|", maxSplits: 3, omittingEmptySubsequences: false).map(String.init)
          if parts.count >= 4 && parts != self.endpointName && parts.caseInsensitiveCompare(self.activeChannel) == .orderedSame {
            let hdrLen = "\(parts)|\(parts)|\(parts)|".utf8.count
            if pkt.count > hdrLen { self.playPcm(pkt.subdata(in: hdrLen..<pkt.count)) }
          }
        }
      }
    }

    DispatchQueue.global(qos: .utility).async { [weak self] in
      var bcast = sockaddr_in()
      bcast.sin_family = sa_family_t(AF_INET)
      bcast.sin_port = in_port_t(41234).bigEndian
      bcast.sin_addr.s_addr = inet_addr("255.255.255.255")
      while let self = self, self.running {
        let msg = "WB_HELLO|\(self.endpointName)|\(self.activeChannel)".data(using: .utf8)!
        msg.withUnsafeBytes { raw in
          if let ptr = raw.baseAddress {
            withUnsafePointer(to: &bcast) {
              $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { _ = sendto(fd, ptr, msg.count, 0, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
            }
          }
        }
        self.emitPeers()
        Thread.sleep(forTimeInterval: 1.5)
      }
    }
    resolve(true)
  }

  @objc func setActiveMeshChannel(_ channel: String, live: Bool, resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    activeChannel = channel.trimmingCharacters(in: .whitespacesAndNewlines)
    micLive = live
    setupPlayback()
    guard let engine = audioEngine else { resolve(true); return }
    let input = engine.inputNode
    input.removeTap(onBus: 0)
    if live && !activeChannel.isEmpty && sockFd >= 0 {
      let inFmt = input.outputFormat(forBus: 0)
      let converter = AVAudioConverter(from: inFmt, to: pcmFormat)
      input.installTap(onBus: 0, bufferSize: 1024, format: inFmt) { [weak self] buffer, _ in
        guard let self = self, self.micLive, let conv = converter else { return }
        let outFrames = AVAudioFrameCount(Double(buffer.frameLength) * (16000.0 / inFmt.sampleRate))
        guard outFrames > 0, let outBuf = AVAudioPCMBuffer(pcmFormat: self.pcmFormat, frameCapacity: outFrames) else { return }
        var err: NSError?
        conv.convert(to: outBuf, error: &err) { _, status in status.pointee = .haveData; return buffer }
        let bytes = Int(outBuf.frameLength * 2)
        guard bytes > 0, let chData = outBuf.int16ChannelData? else { return }
        var pkt = "WB_AUDIO|\(self.endpointName)|\(self.activeChannel)|".data(using: .utf8)!
        pkt.append(UnsafeBufferPointer(start: chData, count: Int(outBuf.frameLength)))
        var bcast = sockaddr_in(); bcast.sin_family = sa_family_t(AF_INET); bcast.sin_port = in_port_t(41234).bigEndian; bcast.sin_addr.s_addr = inet_addr("255.255.255.255")
        pkt.withUnsafeBytes { raw in
          if let ptr = raw.baseAddress {
            withUnsafePointer(to: &bcast) {
              $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { _ = sendto(self.sockFd, ptr, pkt.count, 0, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
            }
          }
        }
      }
    }
    resolve(true)
  }

  @objc func startLoopbackTest(_ enable: Bool, resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    loopbackActive = enable
    setupPlayback()
    guard let engine = audioEngine else { resolve(true); return }
    let input = engine.inputNode
    input.removeTap(onBus: 0)
    if enable {
      let inFmt = input.outputFormat(forBus: 0)
      let converter = AVAudioConverter(from: inFmt, to: pcmFormat)
      input.installTap(onBus: 0, bufferSize: 1024, format: inFmt) { [weak self] buffer, _ in
        guard let self = self, self.loopbackActive, let conv = converter else { return }
        let outFrames = AVAudioFrameCount(Double(buffer.frameLength) * (16000.0 / inFmt.sampleRate))
        guard outFrames > 0, let outBuf = AVAudioPCMBuffer(pcmFormat: self.pcmFormat, frameCapacity: outFrames) else { return }
        var err: NSError?
        conv.convert(to: outBuf, error: &err) { _, status in status.pointee = .haveData; return buffer }
        self.playerNode?.scheduleBuffer(outBuf, completionHandler: nil)
      }
    }
    resolve(true)
  }

  @objc func stopMeshNode(_ resolve: @escaping RCTPromiseResolveBlock, reject: @escaping RCTPromiseRejectBlock) {
    running = false; micLive = false
    audioEngine?.inputNode.removeTap(onBus: 0)
    if sockFd >= 0 { close(sockFd); sockFd = -1 }
    lock.lock(); peers.removeAll(); lock.unlock()
    resolve(true)
  }
}
