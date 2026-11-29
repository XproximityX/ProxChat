import Foundation
import Network
import AVFoundation
import React

@objc(MeshNearbyModule)
class MeshNearbyModule: RCTEventEmitter {
  private let port: UInt16 = 41234
  private var listener: NWListener?
  private var sendConn: NWConnection?
  private var engine: AVAudioEngine?
  private var playerNode: AVAudioPlayerNode?
  private var running = false
  private var micLive = false
  private var endpointName = ""
  private var activeChannel = ""
  private var peers: [String: (name: String, ts: TimeInterval)] = [:]
  private var helloTimer: Timer?
  private let pcmFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 16000, channels: 1, interleaved: true)!

  override static func requiresMainQueueSetup() -> Bool { return false }
  override func supportedEvents() -> [String]! { return ["onMeshPeersChanged"] }

  private func emitPeers() {
    let now = Date().timeIntervalSince1970
    var list: [[String: String]] = []
    for (ip, info) in peers where (now - info.ts) < 10.0 {
      list.append(["id": ip, "name": info.name, "ip": ip])
    }
    sendEvent(withName: "onMeshPeersChanged", body: list)
  }

  private func sendBroadcast(_ data: Data) {
    sendConn?.send(content: data, completion: .contentProcessed({ _ in }))
  }

  @objc func startMesh(_ name: String, channel: String) {
    endpointName = name
    activeChannel = channel
    if running { return }
    running = true
    peers.removeAll()

    let session = AVAudioSession.sharedInstance()
    try? session.setCategory(.playAndRecord, mode: .voiceChat, options: [.defaultToSpeaker, .allowBluetooth])
    try? session.setActive(true)

    let params = NWParameters.udp
    params.allowLocalEndpointReuse = true
    if let nwPort = NWEndpoint.Port(rawValue: port) {
      sendConn = NWConnection(host: "255.255.255.255", port: nwPort, using: params)
      sendConn?.start(queue: .global(qos: .userInteractive))

      if let l = try? NWListener(using: params, on: nwPort) {
        listener = l
        l.newConnectionHandler = { [weak self] conn in
          conn.start(queue: .global(qos: .userInteractive))
          self?.receiveLoop(on: conn)
        }
        l.start(queue: .global(qos: .userInteractive))
      }
    }

    let eng = AVAudioEngine()
    let player = AVAudioPlayerNode()
    eng.attach(player)
    eng.connect(player, to: eng.mainMixerNode, format: pcmFormat)

    let input = eng.inputNode
    let hwFormat = input.outputFormat(forBus: 0)
    if let converter = AVAudioConverter(from: hwFormat, to: pcmFormat) {
      input.installTap(onBus: 0, bufferSize: 1024, format: hwFormat) { [weak self] buffer, _ in
        guard let self = self, self.running, self.micLive, !self.activeChannel.isEmpty else { return }
        let frameCap = AVAudioFrameCount(Double(buffer.frameLength) * (16000.0 / hwFormat.sampleRate)) + 1
        guard let outBuf = AVAudioPCMBuffer(pcmFormat: self.pcmFormat, frameCapacity: frameCap) else { return }
        var error: NSError?
        converter.convert(to: outBuf, error: &error) { _, outStatus in
          outStatus.pointee = .haveData
          return buffer
        }
        if let chData = outBuf.int16ChannelData, outBuf.frameLength > 0 {
          let byteCount = Int(outBuf.frameLength) * 2
          let pcmBytes = Data(bytes: chData.pointee, count: byteCount)
          if let prefix = "WB_AUDIO|\(self.endpointName)|\(self.activeChannel)|".data(using: .utf8) {
            var pkt = Data()
            pkt.append(prefix)
            pkt.append(pcmBytes)
            self.sendBroadcast(pkt)
          }
        }
      }
    }

    try? eng.start()
    player.play()
    engine = eng
    playerNode = player

    DispatchQueue.main.async {
      self.helloTimer?.invalidate()
      self.helloTimer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] _ in
        guard let self = self, self.running else { return }
        if let d = "WB_HELLO|\(self.endpointName)|\(self.activeChannel)".data(using: .utf8) {
          self.sendBroadcast(d)
        }
        self.emitPeers()
      }
    }
  }

  private func receiveLoop(on conn: NWConnection) {
    conn.receiveMessage { [weak self] data, _, _, error in
      guard let self = self, self.running else { return }
      if let data = data, !data.isEmpty {
        let ip: String
        if case let .hostPort(host, _) = conn.endpoint { ip = "\(host)" } else { ip = "peer" }
        let headerStr = String(data: data.prefix(128), encoding: .utf8) ?? ""
        if headerStr.hasPrefix("WB_HELLO|"), let full = String(data: data, encoding: .utf8) {
          let parts = full.split(separator: "|", omittingEmptySubsequences: false).map(String.init)
          let peerUser = parts.dropFirst(1).first ?? ""
          if !peerUser.isEmpty && peerUser != self.endpointName {
            self.peers[ip] = (peerUser, Date().timeIntervalSince1970)
            self.emitPeers()
          }
        } else if headerStr.hasPrefix("WB_AUDIO|") {
          let parts = headerStr.split(separator: "|", maxSplits: 3, omittingEmptySubsequences: false).map(String.init)
          let sender = parts.dropFirst(1).first ?? ""
          let ch = parts.dropFirst(2).first ?? ""
          if !sender.isEmpty && sender != self.endpointName && ch.caseInsensitiveCompare(self.activeChannel) == .orderedSame {
            let prefixLen = "\(parts.first ?? "WB_AUDIO")|\(sender)|\(ch)|".utf8.count
            if data.count > prefixLen {
              let audioData = data.subdata(in: prefixLen..<data.count)
              let frames = AVAudioFrameCount(audioData.count / 2)
              if frames > 0, let buf = AVAudioPCMBuffer(pcmFormat: self.pcmFormat, frameCapacity: frames), let dst = buf.int16ChannelData {
                buf.frameLength = frames
                audioData.copyBytes(to: UnsafeMutableBufferPointer(start: dst.pointee, count: Int(frames)))
                self.playerNode?.scheduleBuffer(buf, completionHandler: nil)
              }
            }
          }
        }
      }
      if error == nil { self.receiveLoop(on: conn) }
    }
  }

  @objc func updateMeshState(_ channel: String, isMicLive: Bool) {
    activeChannel = channel
    micLive = isMicLive
  }

  @objc func stopMesh() {
    running = false
    micLive = false
    helloTimer?.invalidate()
    helloTimer = nil
    engine?.inputNode.removeTap(onBus: 0)
    playerNode?.stop()
    engine?.stop()
    engine = nil
    playerNode = nil
    listener?.cancel()
    listener = nil
    sendConn?.cancel()
    sendConn = nil
    peers.removeAll()
    emitPeers()
  }
}