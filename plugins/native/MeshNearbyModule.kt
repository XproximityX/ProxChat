package com.xproximity.client

import android.media.*
import com.facebook.react.bridge.*
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.net.*
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

class MeshNearbyModule(private val reactCtx: ReactApplicationContext) : ReactContextBaseJavaModule(reactCtx) {
    override fun getName(): String = "MeshNearbyModule"

    private val running = AtomicBoolean(false)
    private val loopbackActive = AtomicBoolean(false)
    private var endpointName = "P2P:Android"
    @Volatile private var activeChannel = ""
    @Volatile private var micLive = false
    private var socket: DatagramSocket? = null
    private val peers = ConcurrentHashMap<String, Pair<String, Long>>()

    private fun emitPeers() {
        val now = System.currentTimeMillis()
        peers.entries.removeIf { now - it.value.second > 7000 }
        val arr = Arguments.createArray()
        peers.forEach { (ip, info) ->
            val map = Arguments.createMap()
            map.putString("id", ip)
            val rawName = info.first
            map.putString("name", rawName.removePrefix("GW:").removePrefix("P2P:"))
            map.putString("role", if (rawName.startsWith("GW:")) "gateway" else "peer")
            map.putInt("rssi", -45)
            arr.pushMap(map)
        }
        val payload = Arguments.createMap().apply { putArray("peers", arr) }
        reactCtx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)?.emit("MeshPeersChanged", payload)
    }

    @ReactMethod
    fun startMeshNode(name: String, advertise: Boolean, discover: Boolean, promise: Promise) {
        endpointName = name
        if (running.getAndSet(true)) { promise.resolve(true); return }
        try {
            val sock = DatagramSocket(null).apply { reuseAddress = true; broadcast = true; bind(InetSocketAddress(41234)) }
            socket = sock
            Thread {
                val track = AudioTrack.Builder()
                    .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                    .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(16000).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                    .setBufferSizeInBytes(3200).setTransferMode(AudioTrack.MODE_STREAM).build()
                track.play()
                val buf = ByteArray(2048)
                while (running.get()) {
                    try {
                        val pkt = DatagramPacket(buf, buf.size)
                        sock.receive(pkt)
                        val senderIp = pkt.address?.hostAddress ?: continue
                        val header = String(pkt.data, 0, minOf(pkt.length, 64), Charsets.UTF_8)
                        if (header.startsWith("WB_HELLO|")) {
                            val parts = String(pkt.data, 0, pkt.length, Charsets.UTF_8).split("|")
                            if (parts.size >= 2 && parts != endpointName) { peers[senderIp] = Pair(parts, System.currentTimeMillis()); emitPeers() }
                        } else if (header.startsWith("WB_AUDIO|")) {
                            val fullStr = String(pkt.data, 0, minOf(pkt.length, 128), Charsets.UTF_8)
                            val s1 = fullStr.indexOf('|'); val s2 = fullStr.indexOf('|', s1 + 1); val s3 = fullStr.indexOf('|', s2 + 1)
                            if (s3 > 0) {
                                val sender = fullStr.substring(s1 + 1, s2); val ch = fullStr.substring(s2 + 1, s3)
                                val off = fullStr.substring(0, s3 + 1).toByteArray(Charsets.UTF_8).size
                                if (sender != endpointName && activeChannel.equals(ch, ignoreCase = true) && pkt.length > off) track.write(pkt.data, off, pkt.length - off)
                            }
                        }
                    } catch (_: Exception) {}
                }
                try { track.stop(); track.release() } catch (_: Exception) {}
            }.start()
