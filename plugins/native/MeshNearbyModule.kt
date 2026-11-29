package com.xproximity.client

import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.NetworkInterface
import java.util.concurrent.ConcurrentHashMap

class MeshNearbyModule(private val reactCtx: ReactApplicationContext) : ReactContextBaseJavaModule(reactCtx) {
    override fun getName(): String = "MeshNearbyModule"

    private val port = 41234
    @Volatile private var running = false
    @Volatile private var micLive = false
    @Volatile private var endpointName = ""
    @Volatile private var activeChannel = ""
    private var socket: DatagramSocket? = null
    private val peers = ConcurrentHashMap<String, Pair<String, Long>>()

    private fun emitPeers() {
        try {
            val arr = Arguments.createArray()
            val now = System.currentTimeMillis()
            for ((ip, entry) in peers) {
                if (now - entry.second < 10000L) {
                    val map = Arguments.createMap()
                    map.putString("id", ip)
                    map.putString("name", entry.first)
                    map.putString("ip", ip)
                    arr.pushMap(map)
                }
            }
            reactCtx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit("onMeshPeersChanged", arr)
        } catch (_: Exception) {}
    }

    private fun broadcastBytes(data: ByteArray) {
        val sock = socket ?: return
        try {
            val interfaces = NetworkInterface.getNetworkInterfaces() ?: return
            for (intf in interfaces) {
                if (!intf.isUp || intf.isLoopback) continue
                for (addr in intf.interfaceAddresses) {
                    val bcast = addr.broadcast ?: continue
                    try { sock.send(DatagramPacket(data, data.size, bcast, port)) } catch (_: Exception) {}
                }
            }
            sock.send(DatagramPacket(data, data.size, InetAddress.getByName("255.255.255.255"), port))
        } catch (_: Exception) {}
    }

    @ReactMethod
    fun startMesh(name: String, channel: String) {
        endpointName = name
        activeChannel = channel
        if (running) return
        running = true
        peers.clear()
        try {
            socket = DatagramSocket(port).apply { broadcast = true; reuseAddress = true }
        } catch (_: Exception) {
            running = false
            return
        }

        Thread {
            val sampleRate = 16000
            val minBuf = AudioTrack.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
            val track = AudioTrack.Builder()
                .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(sampleRate).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                .setBufferSizeInBytes(maxOf(minBuf, 2048))
                .setTransferMode(AudioTrack.MODE_STREAM)
                .build()
            try { track.play() } catch (_: Exception) {}

            val buf = ByteArray(2048)
            while (running) {
                try {
                    val pkt = DatagramPacket(buf, buf.size)
                    socket?.receive(pkt) ?: break
                    val senderIp = pkt.address?.hostAddress ?: continue
                    val header = String(pkt.data, 0, minOf(pkt.length, 64), Charsets.UTF_8)
                    if (header.startsWith("WB_HELLO|")) {
                        val parts = String(pkt.data, 0, pkt.length, Charsets.UTF_8).split("|")
                        val peerUser = parts.getOrNull(1) ?: ""
                        if (peerUser.isNotEmpty() && peerUser != endpointName) {
                            peers[senderIp] = Pair(peerUser, System.currentTimeMillis())
                            emitPeers()
                        }
                    } else if (header.startsWith("WB_AUDIO|")) {
                        val fullStr = String(pkt.data, 0, minOf(pkt.length, 128), Charsets.UTF_8)
                        val s1 = fullStr.indexOf('|')
                        val s2 = fullStr.indexOf('|', s1 + 1)
                        val s3 = fullStr.indexOf('|', s2 + 1)
                        if (s3 > 0) {
                            val sender = fullStr.substring(s1 + 1, s2)
                            val ch = fullStr.substring(s2 + 1, s3)
                            val off = fullStr.substring(0, s3 + 1).toByteArray(Charsets.UTF_8).size
                            if (sender != endpointName && activeChannel.equals(ch, ignoreCase = true) && pkt.length > off) {
                                track.write(pkt.data, off, pkt.length - off)
                            }
                        }
                    }
                } catch (_: Exception) {}
            }
            try { track.stop(); track.release() } catch (_: Exception) {}
        }.start()

        Thread {
            while (running) {
                val hello = "WB_HELLO|$endpointName|$activeChannel".toByteArray(Charsets.UTF_8)
                broadcastBytes(hello)
                emitPeers()
                try { Thread.sleep(2000) } catch (_: Exception) {}
            }
        }.start()

        Thread {
            val sampleRate = 16000
            val recBufSize = maxOf(AudioRecord.getMinBufferSize(sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT), 1280)
            var recorder: AudioRecord? = null
            val pcm = ByteArray(640)
            while (running) {
                if (micLive && activeChannel.isNotEmpty()) {
                    if (recorder == null) {
                        try {
                            recorder = AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, sampleRate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, recBufSize)
                            recorder.startRecording()
                        } catch (_: Exception) { recorder = null }
                    }
                    val read = try { recorder?.read(pcm, 0, pcm.size) ?: -1 } catch (_: Exception) { -1 }
                    if (read > 0) {
                        val prefix = "WB_AUDIO|$endpointName|$activeChannel|".toByteArray(Charsets.UTF_8)
                        val packet = ByteArray(prefix.size + read)
                        System.arraycopy(prefix, 0, packet, 0, prefix.size)
                        System.arraycopy(pcm, 0, packet, prefix.size, read)
                        broadcastBytes(packet)
                    }
                } else {
                    if (recorder != null) {
                        try { recorder.stop(); recorder.release() } catch (_: Exception) {}
                        recorder = null
                    }
                    try { Thread.sleep(100) } catch (_: Exception) {}
                }
            }
            try { recorder?.stop(); recorder?.release() } catch (_: Exception) {}
        }.start()
    }

    @ReactMethod
    fun updateMeshState(channel: String, isMicLive: Boolean) {
        activeChannel = channel
        micLive = isMicLive
    }

    @ReactMethod
    fun stopMesh() {
        running = false
        micLive = false
        peers.clear()
        try { socket?.close() } catch (_: Exception) {}
        socket = null
        emitPeers()
    }
}