package com.xproximity.client

import android.annotation.SuppressLint
import android.bluetooth.*
import android.bluetooth.le.*
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.media.*
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.NoiseSuppressor
import android.net.ConnectivityManager
import android.net.Network
import android.os.*
import android.util.Base64
import com.facebook.react.bridge.*
import com.livekit.reactnative.LiveKitReactNative
import livekit.org.webrtc.AudioTrackSink
import java.nio.ByteOrder
import java.util.UUID
import java.util.concurrent.LinkedBlockingDeque
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin
import kotlin.random.Random

/** Voice gate with an ambient-compensating noise floor, in dBFS over 20 ms frames (same as iOS). */
private class TxGate {
    var floorDb = -50.0
        private set
    var thresholdDb = -38.0
        private set
    private val window = ArrayDeque<Double>()      // last 1 s of levels
    private var hang = 0
    private var lastAt = 0L
    private var channel = ""

    fun process(db: Double, now: Long, ch: String, trimDb: Double, boostDb: Double): Boolean {
        // Neither a hangover nor the level history carries over a pause in capture (mute) or onto another channel.
        if (now - lastAt > 300 || ch != channel) { hang = 0; window.clear() }
        lastAt = now; channel = ch
        // Digital silence (muted or dead input) says nothing about the room.
        if (db > -90) {
            window.addLast(db)
            if (window.size > WINDOW_FRAMES) window.removeFirst()
        }
        thresholdDb = minOf(-3.0, floorDb + margin(floorDb) - trimDb)
        val boost = if (hang == 0) boostDb else 0.0
        val loud = db > minOf(-3.0, thresholdDb + boost)
        if (loud) hang = HANG_FRAMES
        val open = loud || hang > 0
        if (!loud && hang > 0) hang--
        if (db > -90) adapt(db, open)
        return open
    }

    /** Speech swings by well over 5 dB within a second; machinery does not. Steady sound is therefore learned even while
     *  it holds the gate open (walking into a plant room), otherwise the floor is frozen during speech and hangover. */
    private fun adapt(db: Double, speech: Boolean) {
        var target = db
        var rate = 0.0                             // fraction of the gap closed per frame
        val sorted = if (window.size == WINDOW_FRAMES) window.sorted() else null
        if (sorted != null && sorted[WINDOW_FRAMES * 9 / 10] - sorted[WINDOW_FRAMES / 10] < 5) {
            target = sorted[WINDOW_FRAMES / 2]; rate = 0.08         // ~0.25 s
        } else if (db < floorDb) {
            rate = 0.064                                            // ~0.3 s
        } else if (!speech) {
            rate = 0.013                                            // ~1.5 s
        }
        floorDb = (floorDb + (target - floorDb) * rate).coerceIn(-62.0, -6.0)
    }

    /** Required level above the floor: wide in quiet rooms, narrow where the mic's AGC compresses loud ambience. */
    private fun margin(floor: Double): Double {
        if (floor <= CURVE[0].first) return CURVE[0].second
        for (i in 1 until CURVE.size) {
            val (x1, y1) = CURVE[i]
            if (floor <= x1) {
                val (x0, y0) = CURVE[i - 1]
                return y0 + (y1 - y0) * (floor - x0) / (x1 - x0)
            }
        }
        return CURVE.last().second
    }

    private companion object {
        const val WINDOW_FRAMES = 50
        const val HANG_FRAMES = 23                 // 460 ms, so word endings are not clipped
        val CURVE = listOf(-50.0 to 12.0, -38.0 to 8.0, -18.0 to 4.5, -12.0 to 3.5)
    }
}

/**
 * BLE GATT voice mesh — Android counterpart of MeshNearbyModule.swift.
 *
 * Wire format (byte-identical to iOS):
 *   [0] type 0x01 hello / 0x02 voice / 0x03 control / 0x04 PIN-tagged voice   [1] ttl   [2..5] pid UInt32 BE
 *   [6] flags (bit0 = gateway, bit1 = came over WAN, bit2 = sender must not be bridged to WAN,
 *              bit3 = flood: a WAN proxy off the gateway route needs it)         [7] gwHops
 *   [8] sLen + sender UTF-8 (<=24)     [.] cLen + channel UTF-8 (<=24)
 *   0x04 only: [.] 4-byte PIN tag, big-endian (src/mesh/pinTag.ts)
 *   body: hello = bestParent UTF-8 (<=24)
 *         voice = predHi, predLo, stepIdx, then 80 bytes of IMA-ADPCM nibbles (low nibble first)
 *
 * Threading: every piece of mesh/BLE state is owned by a single HandlerThread (bleHandler),
 * mirroring Swift's serial `bleQueue`. Mic capture and playback each run on a dedicated thread.
 */
@SuppressLint("MissingPermission")
class MeshNearbyModule(private val reactCtx: ReactApplicationContext) : ReactContextBaseJavaModule(reactCtx) {
    override fun getName(): String = "MeshNearbyModule"

    companion object {
        val SERVICE_UUID: UUID = UUID.fromString("7B4A0001-574F-524B-4241-4E4400000001")
        val CHAR_UUID: UUID    = UUID.fromString("7B4A0002-574F-524B-4241-4E4400000002")
        val CCCD_UUID: UUID    = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")
        const val SAMPLE_RATE    = 8000
        const val CAPTURE_RATE   = 16000
        const val FRAME_SAMPLES  = 160          // 20 ms @ 8 kHz -> 3 + 80 bytes ADPCM
        const val MAX_TTL: Byte  = 8
        const val PEER_TTL_MS    = 12_000L
        const val HELLO_MS       = 2_500L
        const val CTRL_GAP_MS    = 100L         // hello/control de-dup window (voice bypasses, like iOS FIX 4)
        const val LINK_Q_MAX     = 10           // ~200 ms of voice per link
        const val LINK_BUSY_TIMEOUT_MS = 300L
        const val LINK_MAX_RETRIES = 10
        const val CONNECT_TIMEOUT_MS = 10_000L
        // Per-talker jitter buffer, in 20 ms frames (same values as iOS).
        const val JITTER_PREBUFFER = 4          // 80 ms before a talk-spurt starts
        const val JITTER_MAX       = 14         // hard latency cap, then trim back to the prebuffer
        const val JITTER_FLUSH_MS  = 100L       // play a short tail even if it never reached the prebuffer
        const val STREAM_IDLE_MS   = 5_000L
        const val MAX_STREAMS      = 16         // talkers with a jitter buffer at once
        const val RX_SPEAKER_MS    = 100L       // UI playback indicator: one event per talker per 100 ms at most
        const val RX_VOICE_RMS     = 0.010f     // -40 dBFS: an open mic in a quiet room stays below this (same as iOS)
        const val RX_FLOOR_RATIO   = 2.5f       // and a noisy mic must rise this far above its own floor
        const val RX_ECHO_BOOST_DB = 14.0      // on the TX gate while our speaker plays voice (same as iOS)
        const val RX_ECHO_TAIL_MS  = 300L       // and for the acoustic tail after it
        const val WEBRTC_MIC_FRESH_MS = 300L    // WebRTC samples newer than this => WebRTC owns the mic
        const val GW_MIC_GRACE_MS  = 1_500L     // GW: let LiveKit publish first before opening our own recorder
        const val REQ_MTU        = 247
        const val FLAG_GW = 1
        const val FLAG_WAN = 2
        const val FLAG_NO_WAN = 4
        const val FLAG_FLOOD = 8
        /** Voice of a PIN-protected channel: the 0x02 layout plus a 4-byte PIN tag after the channel name.
         *  Older builds do not play an unknown type, so they stay silent instead of decoding the tag as audio. */
        const val TYPE_VOICE: Byte = 0x02
        const val TYPE_VOICE_PIN: Byte = 0x04
        const val PIN_TAG_LEN = 4
        const val TAP_BATCH      = 2            // 40 ms of voice per JS event: one event per frame floods the JS thread
        const val TAP_FLUSH_MS   = 60L
        const val MAX_VOICE_BODY = 128
        const val RADIO_GAP_MS   = 8_000L       // Android blocks an app that starts more than 5 scans in 30 s
        const val SCAN_MAX_MS    = 25 * 60_000L // and silently stops reporting for a scan older than 30 min
        const val NET_LOST_MS    = 1_200L       // Wi-Fi -> mobile data leaves a short gap that is not an outage
        /** Manufacturer ID 0xFFFF (reserved for testing) carries a 4-byte per-session node tag in both
         *  the legacy 1M and the extended Coded advertisement, so a scanner that sees one Android node
         *  under two advertising-set addresses connects to it only once. iOS ignores this field. */
        const val MFG_ID         = 0xFFFF
        private const val STATUS_SUCCESS = 0    // BluetoothStatusCodes.SUCCESS

        private val IDX_TBL = intArrayOf(-1,-1,-1,-1,2,4,6,8,-1,-1,-1,-1,2,4,6,8)
        private val STP_TBL = intArrayOf(7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,
            45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,
            408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,
            2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,
            11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767)
    }

    // ───────────────────────────── IMA-ADPCM (identical to Swift) ─────────────────────────────
    // Encoder state is only touched by the capture thread.
    private var encPred = 0; private var encIdx = 0

    private fun encodeFramedAdpcm(pcm: ShortArray, count: Int): ByteArray {
        val hdrPred = encPred; val hdrIdx = encIdx
        val out = ByteArray(3 + (count + 1) / 2)
        out[0] = ((hdrPred shr 8) and 0xFF).toByte()   // big-endian, high byte first (matches iOS)
        out[1] = (hdrPred and 0xFF).toByte()
        out[2] = (hdrIdx and 0xFF).toByte()
        var i = 0
        while (i < count) {
            val n1 = encSample(pcm[i].toInt())
            val n2 = if (i + 1 < count) encSample(pcm[i + 1].toInt()) else 0
            out[3 + i / 2] = ((n2 shl 4) or (n1 and 0x0F)).toByte()
            i += 2
        }
        return out
    }

    private fun encSample(s: Int): Int {
        var diff = s - encPred; var sign = 0
        if (diff < 0) { sign = 8; diff = -diff }
        val step = STP_TBL[encIdx]; var nib = 0; var rem = diff
        if (rem >= step)          { nib = nib or 4; rem -= step }
        if (rem >= (step shr 1))  { nib = nib or 2; rem -= (step shr 1) }
        if (rem >= (step shr 2))  { nib = nib or 1 }
        var vp = step shr 3
        if ((nib and 4) != 0) vp += step
        if ((nib and 2) != 0) vp += step shr 1
        if ((nib and 1) != 0) vp += step shr 2
        encPred = (if (sign != 0) encPred - vp else encPred + vp).coerceIn(-32768, 32767)
        encIdx  = (encIdx + IDX_TBL[nib or sign]).coerceIn(0, 88)
        return nib or sign
    }

    private fun decodeFramedAdpcm(data: ByteArray, off: Int, len: Int): ShortArray {
        if (len <= 3) return ShortArray(0)
        var pred = ((data[off].toInt() and 0xFF) shl 8) or (data[off + 1].toInt() and 0xFF)
        if (pred >= 32768) pred -= 65536
        var idx = (data[off + 2].toInt() and 0xFF).coerceIn(0, 88)
        val bodyLen = len - 3
        val out = ShortArray(bodyLen * 2)
        for (i in 0 until bodyLen) {
            val b = data[off + 3 + i].toInt() and 0xFF
            for (n in 0..1) {
                val c = if (n == 0) (b and 0x0F) else ((b shr 4) and 0x0F)
                val step = STP_TBL[idx]; var vp = step shr 3
                if ((c and 4) != 0) vp += step
                if ((c and 2) != 0) vp += step shr 1
                if ((c and 1) != 0) vp += step shr 2
                pred = (if ((c and 8) != 0) pred - vp else pred + vp).coerceIn(-32768, 32767)
                idx = (idx + IDX_TBL[c]).coerceIn(0, 88)
                out[i * 2 + n] = pred.toShort()
            }
        }
        return out
    }

    // ───────────────────────────── any rate -> 8 kHz anti-alias resampler ─────────────────────────────
    /** Windowed-sinc low-pass (fc = 3.5 kHz) at the input rate + fractional read. Streaming-safe, so
     *  44.1 kHz (non-integer ratio) stays at true 8 kHz instead of drifting. */
    private class Resampler(val inRate: Int) {
        private val step = inRate.toDouble() / SAMPLE_RATE
        private val n = if (inRate <= SAMPLE_RATE) 1 else ((15 * step).toInt() * 2 + 1)
        private val taps = FloatArray(n)
        private var hist = FloatArray(n)                    // n-1 FIR history + 1 for interpolation
        private var pos = 0.0                               // next output position relative to the new block (> -1)
        init {
            if (n == 1) taps[0] = 1f else {
                val fc = 3500.0 / inRate; val m = (n - 1) / 2.0; var sum = 0.0
                for (k in 0 until n) {
                    val x = k - m
                    val sinc = if (x == 0.0) 2 * fc else sin(2 * PI * fc * x) / (PI * x)
                    taps[k] = (sinc * (0.54 - 0.46 * cos(2 * PI * k / (n - 1)))).toFloat(); sum += taps[k]
                }
                for (k in 0 until n) taps[k] = (taps[k] / sum).toFloat()
            }
        }
        private fun fir(buf: FloatArray, j: Int): Float { var a = 0f; for (k in 0 until n) a += taps[k] * buf[j - k]; return a }
        fun process(input: ShortArray, count: Int): ShortArray {
            if (inRate == SAMPLE_RATE) return input.copyOf(count)
            val h = hist.size; val buf = FloatArray(h + count)
            System.arraycopy(hist, 0, buf, 0, h)
            for (i in 0 until count) buf[h + i] = input[i].toFloat()
            val out = ShortArray((count / step).toInt() + 2); var o = 0
            while (pos <= count - 1) {
                val f = kotlin.math.floor(pos); val frac = (pos - f).toFloat(); val j = h + f.toInt()
                var v = fir(buf, j)
                if (frac > 1e-6f) v += frac * (fir(buf, j + 1) - v)
                out[o++] = v.toInt().coerceIn(-32768, 32767).toShort()
                pos += step
            }
            pos -= count
            hist = buf.copyOfRange(buf.size - h, buf.size)
            return out.copyOf(o)
        }
    }

    // ───────────────────────────── State ─────────────────────────────
    data class PeerInfo(
        val name: String, val role: String, var gwHops: Int, var reportedParent: String,
        var rssi: Int, var bleAddr: String?, var lastSeen: Long, var channel: String = ""
    )

    /** One direction-agnostic BLE pipe to a remote device, with its own serialized send queue. */
    private class Link(val addr: String, val isClient: Boolean) {
        val q = ArrayDeque<ByteArray>()
        var busy = false; var busySince = 0L; var retries = 0; var retryPending = false
        var ready = false                    // client: CCCD enabled; server: remote subscribed
        var mtu = 23
        var gatt: BluetoothGatt? = null
        var char: BluetoothGattCharacteristic? = null
        var device: BluetoothDevice? = null
        var createdAt = SystemClock.uptimeMillis()
        var mtuLogged = false
        var tag: Int? = null                 // client: node tag from the advert we connected through
        val key get() = (if (isClient) "C:" else "S:") + addr
    }

    @Volatile private var running = false
    @Volatile private var micLive = false
    @Volatile private var loopbackActive = false
    @Volatile private var endpointName = ""
    @Volatile private var activeChannel = ""
    /** Name used before an in-place GW<->P2P switch: our own late packets must not come back as a peer. */
    @Volatile private var previousName = ""
    @Volatile private var readyLinks = 0
    /** Lower-cased wire channel names to play, or null until JS configures it (then: activeChannel). */
    @Volatile private var rxChannels: Set<String>? = null
    /** "channel|GW:identity" (lower-case wire form) already audible over LiveKit — never play twice. */
    @Volatile private var wanSpeakers: Set<String> = emptySet()
    @Volatile private var generation = 0
    // WAN bridge configuration (see setWanBridge).
    @Volatile private var tapLocal = false
    @Volatile private var tapMesh: Set<String> = emptySet()
    @Volatile private var wanMuted = false
    @Volatile private var txFlags = 0
    /** Lower-cased wire channel name -> PIN tag (see src/mesh/pinTag.ts). A channel that is not listed has no PIN. */
    @Volatile private var pinTags: Map<String, Int> = emptyMap()

    // Owned by bleHandler thread:
    private var myGwHops = 255; private var myBestParent = ""
    private var btAdapter: BluetoothAdapter? = null
    private var gattServer: BluetoothGattServer? = null
    private var meshChar: BluetoothGattCharacteristic? = null
    private var advertiser: BluetoothLeAdvertiser? = null
    private var scanner: BluetoothLeScanner? = null
    private var shouldAdvertise = true
    private var codedPhy = false
    /** Current Coded PHY coding preference: S8 for pure relays (max range), S2 when on a channel (headroom). */
    private var codedOption = 0
    private var nodeTag = 0
    private val tagToAddr = HashMap<Int, String>()
    private var extAdvStarted = false
    private val clientLinks = HashMap<String, Link>()
    private val serverLinks = HashMap<String, Link>()
    private val ctrlUntil   = HashMap<String, Long>()
    private val addrRssi    = HashMap<String, Int>()
    private val peers       = HashMap<String, PeerInfo>()
    private val seenIds     = HashSet<Int>()
    private val seenOrder   = ArrayDeque<Int>()
    private var session = Any()
    private val subscribedAddrs = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()

    private val bleThread = HandlerThread("workband.ble.mesh").apply { start() }
    private val bleHandler = Handler(bleThread.looper)
    private fun onBle(fn: () -> Unit) {
        if (Looper.myLooper() == bleThread.looper) fn() else bleHandler.post(Runnable { fn() })
    }
    private fun postSession(delayMs: Long, fn: () -> Unit) {
        bleHandler.postAtTime(Runnable { fn() }, session, SystemClock.uptimeMillis() + delayMs)
    }

    // Per-talker jitter buffers (shared between bleHandler and playback thread).
    private class RxStream { val q = ArrayDeque<ShortArray>(); var buffering = true; var firstAt = 0L; var lastAt = 0L }
    private val rxLock = ReentrantLock()
    private val rxCond = rxLock.newCondition()
    private val streams = HashMap<String, RxStream>()

    // Mic samples shared from WebRTC's own AudioRecord while a LiveKit track is capturing.
    private class MicChunk(val pcm: ShortArray, val rate: Int)
    private val webrtcMic = LinkedBlockingDeque<MicChunk>(20)
    @Volatile private var webrtcMicAt = 0L
    @Volatile private var wantMic = false
    // Diagnostics, sent once a second as MeshAudioDiag from the capture thread (Mesh Diagnostics header).
    private val dRtcFrames = java.util.concurrent.atomic.AtomicInteger()
    private val dRxVoiced = java.util.concurrent.atomic.AtomicInteger()
    private val dRxSilent = java.util.concurrent.atomic.AtomicInteger()
    private val webrtcSink = AudioTrackSink { data, bits, rate, channels, _, _ ->
        webrtcMicAt = SystemClock.uptimeMillis()
        dRtcFrames.incrementAndGet()
        if (wantMic && bits == 16 && channels > 0) {
            val sb = data.order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
            val pcm = ShortArray(sb.remaining() / channels) { sb.get(it * channels) }
            val chunk = MicChunk(pcm, rate)
            while (!webrtcMic.offerLast(chunk)) webrtcMic.pollFirst()
        }
    }
    private var sinkRegistered = false
    private fun attachWebRtcMic() {
        if (sinkRegistered) return
        try { LiveKitReactNative.audioRecordSamplesDispatcher.registerSink(webrtcSink); sinkRegistered = true }
        catch (e: Throwable) { emitLog("WARN", "Audio", "WebRTC mic share unavailable: ${e.message}") }
    }
    private fun detachWebRtcMic() {
        if (!sinkRegistered) return
        sinkRegistered = false
        try { LiveKitReactNative.audioRecordSamplesDispatcher.unregisterSink(webrtcSink) } catch (_: Throwable) {}
    }

    /** When non-silent incoming voice last went out of the speaker (uptime ms). */
    @Volatile private var lastRxAudioPlayedMs = 0L

    private var micThread: Thread? = null
    private val txGate = TxGate()                  // capture thread only
    @Volatile private var txTrimDb = 0.0           // user trim, positive = more sensitive
    private var playThread: Thread? = null

    // ───────────────────────────── JS events ─────────────────────────────
    private fun emit(name: String, payload: WritableMap) {
        try { if (reactCtx.hasActiveReactInstance()) reactCtx.emitDeviceEvent(name, payload) } catch (_: Exception) {}
    }
    private fun emitLog(level: String, tag: String, msg: String) {
        val m = Arguments.createMap(); m.putString("level", level); m.putString("tag", tag); m.putString("msg", msg)
        emit("MeshDebugLog", m)
    }
    // Coalesced to ~1 event/s per direction: one event per voice packet floods the JS thread.
    private val statCount = IntArray(2); private val statAt = LongArray(2)
    private fun emitStat(dir: String) {          // bleHandler only
        val i = if (dir == "tx") 0 else 1; val now = SystemClock.uptimeMillis()
        statCount[i]++
        if (now - statAt[i] < 1000) return
        val m = Arguments.createMap(); m.putString("dir", dir); m.putInt("count", statCount[i])
        statCount[i] = 0; statAt[i] = now
        emit("MeshPacketStat", m)
    }
    /** UI playback indicator for a talker whose voice was accepted for playback (JS holds it ~300 ms). Only frames
     *  with sound in them count: an open mic in silence still sends 50 frames a second, which used to light the talker
     *  up as soon as it unmuted. bleHandler only. */
    private val rxSpeakerAt = HashMap<String, Long>()
    private val rxFloor = HashMap<String, Float>()
    private fun emitRxSpeaker(sender: String, ch: String, pcm: ShortArray) {
        if (sender.isEmpty() || pcm.isEmpty()) return
        val key = ch.lowercase() + "|" + sender
        var sum = 0.0
        for (v in pcm) { val f = v.toDouble() / 32768.0; sum += f * f }
        val rms = kotlin.math.sqrt(sum / pcm.size).toFloat()
        // Noise floor per talker: follows quieter frames at once, louder ones slowly (~4 s), so speech never becomes it.
        if (rxFloor.size >= 64 && !rxFloor.containsKey(key)) rxFloor.clear()
        val floor0 = rxFloor[key] ?: (RX_VOICE_RMS / RX_FLOOR_RATIO)
        val floor = if (rms < floor0) rms else floor0 + (rms - floor0) * 0.005f
        rxFloor[key] = floor
        val voiced = rms >= maxOf(RX_VOICE_RMS, floor * RX_FLOOR_RATIO)
        if (voiced) dRxVoiced.incrementAndGet() else dRxSilent.incrementAndGet()
        if (!voiced) return
        val now = SystemClock.uptimeMillis()
        if (now - (rxSpeakerAt[key] ?: 0L) < RX_SPEAKER_MS) return
        if (rxSpeakerAt.size >= 64) rxSpeakerAt.values.removeAll { now - it > 1000 }
        rxSpeakerAt[key] = now
        val m = Arguments.createMap(); m.putString("sender", sender); m.putString("channel", ch)
        emit("MeshRxVoice", m)
    }
    private fun emitPeers() {
        recomputeRoute()
        val arr = Arguments.createArray(); val now = System.currentTimeMillis()
        for ((id, info) in peers) {
            if (now - info.lastSeen < PEER_TTL_MS) {
                val m = Arguments.createMap()
                m.putString("id", id); m.putString("name", info.name); m.putString("role", info.role)
                m.putInt("gwHops", info.gwHops); m.putString("transport", "ble")
                m.putString("channel", info.channel)
                arr.pushMap(m)
            }
        }
        val payload = Arguments.createMap(); payload.putArray("peers", arr)
        emit("MeshPeersChanged", payload)
    }

    // Required by NativeEventEmitter on Android.
    @ReactMethod fun addListener(eventName: String) {}
    @ReactMethod fun removeListeners(count: Double) {}

    // ───────────────────────────── Mesh routing (bleHandler) ─────────────────────────────
    private fun recomputeRoute() {
        if (endpointName.startsWith("GW:")) { myGwHops = 0; myBestParent = endpointName; return }
        val now = System.currentTimeMillis()
        var bestHop = 255; var bestScore = Int.MIN_VALUE; var chosen = ""
        for ((name, p) in peers) {
            if (now - p.lastSeen > PEER_TTL_MS || p.reportedParent == endpointName || p.gwHops >= 254) continue
            val candHop = p.gwHops + 1
            val score = p.rssi + (if (name == myBestParent) 15 else 0)
            if (candHop < bestHop || (candHop == bestHop && score > bestScore)) {
                bestHop = candHop; bestScore = score; chosen = name
            }
        }
        myGwHops = bestHop; myBestParent = chosen
    }

    private fun markSeen(pid: Int): Boolean {
        if (!seenIds.add(pid)) return false
        seenOrder.addLast(pid)
        while (seenOrder.size > 256) seenIds.remove(seenOrder.removeFirst())
        return true
    }

    private fun newPid(): Int { var p: Int; do { p = Random.nextInt() } while (p == 0); return p }

    private fun utf8Prefix(s: String, max: Int): ByteArray {
        val b = s.toByteArray(Charsets.UTF_8); return if (b.size <= max) b else b.copyOf(max)
    }

    /** pinTag != 0 turns a voice packet (0x02) into PIN-tagged voice (0x04). */
    private fun buildPacket(type: Byte, ttl: Byte, pid: Int, isGw: Boolean,
                            sender: String, ch: String, body: ByteArray, extraFlags: Int = 0, pinTag: Int = 0): ByteArray {
        recomputeRoute()
        val tagged = type == TYPE_VOICE && pinTag != 0
        val sb = utf8Prefix(sender, 24); val cb = utf8Prefix(ch, 24)
        val out = ByteArray(10 + sb.size + cb.size + (if (tagged) PIN_TAG_LEN else 0) + body.size); var o = 0
        out[o++] = if (tagged) TYPE_VOICE_PIN else type; out[o++] = ttl
        out[o++] = (pid ushr 24).toByte(); out[o++] = (pid ushr 16).toByte()
        out[o++] = (pid ushr 8).toByte();  out[o++] = pid.toByte()
        out[o++] = ((if (isGw) FLAG_GW else 0) or extraFlags).toByte(); out[o++] = myGwHops.coerceIn(0, 255).toByte()
        out[o++] = sb.size.toByte(); System.arraycopy(sb, 0, out, o, sb.size); o += sb.size
        out[o++] = cb.size.toByte(); System.arraycopy(cb, 0, out, o, cb.size); o += cb.size
        if (tagged) {
            out[o++] = (pinTag ushr 24).toByte(); out[o++] = (pinTag ushr 16).toByte()
            out[o++] = (pinTag ushr 8).toByte();  out[o++] = pinTag.toByte()
        }
        System.arraycopy(body, 0, out, o, body.size)
        return out
    }

    private fun isVoice(type: Byte) = type == TYPE_VOICE || type == TYPE_VOICE_PIN
    /** Our tag for a channel; [ch] may already be a wire name. */
    private fun pinTagOf(ch: String) = pinTags[wireName(ch).lowercase()] ?: 0
    /** Big-endian 4-byte PIN tag at [tagAt] (right after the channel name of a 0x04 packet). */
    private fun readPinTag(p: ByteArray, tagAt: Int): Int =
        ((p[tagAt].toInt() and 0xFF) shl 24) or ((p[tagAt + 1].toInt() and 0xFF) shl 16) or
        ((p[tagAt + 2].toInt() and 0xFF) shl 8) or (p[tagAt + 3].toInt() and 0xFF)

    private fun floodPacket(pkt: ByteArray, excludeAddr: String? = null) {
        // Bridged voice starts or ends at a node that need not be on the gateway route, so it always floods.
        val mustFlood = (pkt[6].toInt() and (FLAG_WAN or FLAG_FLOOD)) != 0
        val isUpstreamVoice = isVoice(pkt[0]) && !mustFlood && !endpointName.startsWith("GW:") && myBestParent.isNotEmpty()
        if (isUpstreamVoice) {
            val p = peers[myBestParent]; val a = p?.bleAddr
            val linked = a != null && (clientLinks[a]?.ready == true || serverLinks[a]?.ready == true)
            if (p != null && a != null && linked && System.currentTimeMillis() - p.lastSeen < PEER_TTL_MS) {
                if (a != excludeAddr) { sendToAddr(a, pkt); return }
            }
            // Came from the parent (downstream), or the parent link is gone: flood instead of dropping it.
        }
        val addrs = LinkedHashSet<String>()
        for ((a, l) in clientLinks) if (l.ready) addrs.add(a)
        for ((a, l) in serverLinks) if (l.ready) addrs.add(a)
        for (a in addrs) if (a != excludeAddr) sendToAddr(a, pkt)
    }

    /** One copy per remote device: prefer our client link (write), else our server link (notify). */
    private fun sendToAddr(addr: String, pkt: ByteArray) {
        val link = clientLinks[addr]?.takeIf { it.ready } ?: serverLinks[addr]?.takeIf { it.ready } ?: return
        enqueue(link, pkt)
    }

    private fun wireName(s: String) = String(utf8Prefix(s, 24), Charsets.UTF_8)
    private fun isSelf(sender: String) =
        sender == wireName(endpointName) || (previousName.isNotEmpty() && sender == wireName(previousName))
    private fun refreshLinks() {
        readyLinks = clientLinks.values.count { it.ready } + serverLinks.values.count { it.ready }
    }

    /** Listen gate + PIN gate + WAN de-duplication: a gateway we already hear through LiveKit must not play twice.
     *  [tag] is the frame's PIN tag (0 = none); it must equal ours for the channel, so no PIN or a wrong PIN hears
     *  nothing of a PIN-protected channel, and a PIN channel does not play untagged frames of the same name. */
    private fun shouldPlay(sender: String, ch: String, tag: Int): Boolean {
        val c = ch.lowercase()
        val listen = rxChannels
        if (listen == null) { if (!ch.equals(activeChannel, ignoreCase = true)) return false }
        else if (!listen.contains(c)) return false
        if (tag != (pinTags[c] ?: 0)) return false
        return !wanSpeakers.contains("$c|${sender.lowercase()}")
    }

    /** A frame that is not played may still light the talker indicator (channel muted on this device): same PIN
     *  and WAN de-duplication gates, no listen gate. JS ignores channels we are not in. */
    private fun canIndicate(sender: String, ch: String, tag: Int): Boolean {
        val c = ch.lowercase()
        return tag == (pinTags[c] ?: 0) && !wanSpeakers.contains("$c|${sender.lowercase()}")
    }

    private fun handlePacket(data: ByteArray, srcAddr: String) {
        if (!running || data.size < 10) return
        val type = data[0]; val ttl = data[1].toInt() and 0xFF
        val pid = ((data[2].toInt() and 0xFF) shl 24) or ((data[3].toInt() and 0xFF) shl 16) or
                  ((data[4].toInt() and 0xFF) shl 8) or (data[5].toInt() and 0xFF)
        val flags = data[6].toInt() and 0xFF; val gwHops = data[7].toInt() and 0xFF
        val sLen = data[8].toInt() and 0xFF
        if (data.size < 10 + sLen) return
        val sender = String(data, 9, sLen, Charsets.UTF_8)
        val cLen = data[9 + sLen].toInt() and 0xFF
        val tagged = type == TYPE_VOICE_PIN
        val hdr = 10 + sLen + cLen + (if (tagged) PIN_TAG_LEN else 0)
        if (data.size < hdr) return
        val ch = String(data, 10 + sLen, cLen, Charsets.UTF_8)
        val tag = if (tagged) readPinTag(data, 10 + sLen + cLen) else 0
        if (!markSeen(pid)) return

        val self = isSelf(sender)
        // The talker of a WAN packet is not a radio neighbour: it must not enter the peer or routing tables.
        val fromWan = (flags and FLAG_WAN) != 0
        if (sender.isNotEmpty() && !self && !fromWan) {
            val role = if ((flags and 1) != 0 || sender.startsWith("GW:")) "gateway" else "peer"
            val repParent = if (type == 0x01.toByte() && data.size > hdr) String(data, hdr, data.size - hdr, Charsets.UTF_8) else ""
            val existing = peers[sender]
            val bid = srcAddr
            val rssi = addrRssi[bid] ?: existing?.rssi ?: -65
            peers[sender] = PeerInfo(sender, role, gwHops,
                if (type == 0x01.toByte()) repParent else (existing?.reportedParent ?: ""),
                rssi, bid, System.currentTimeMillis(), ch)
            // The same user after a GW<->P2P switch replaces the old entry instead of counting twice.
            val alias = when {
                sender.startsWith("GW:") -> "P2P:" + sender.substring(3)
                sender.startsWith("P2P:") -> "GW:" + sender.substring(4)
                else -> null
            }
            val replaced = alias != null && peers.remove(alias) != null
            // Never per voice frame (50/s per talker): only when the UI-visible state changed.
            if (existing == null || replaced || existing.channel != ch || existing.role != role) emitPeers()
        }
        // Uplink to WAN only BLE voice that is not already there, and only with our PIN tag for that channel, so
        // nobody without the PIN can talk into a PIN room through us. A GW: talker riding a proxy (FLAG_FLOOD) while
        // its own room connects is still carried (make-before-break).
        val onWanAlready = (flags and (FLAG_WAN or FLAG_NO_WAN)) != 0 ||
            ((flags and FLAG_GW) != 0 && (flags and FLAG_FLOOD) == 0)
        if (isVoice(type) && !self && !onWanAlready && tapMesh.contains(ch.lowercase()) && tag == pinTagOf(ch)) {
            tap("mesh", ch, sender, data)
        }
        if (isVoice(type) && !self && data.size > hdr && !(fromWan && wanMuted)) {
            if (shouldPlay(sender, ch, tag)) {
                emitStat("rx")
                val pcm = decodeFramedAdpcm(data, hdr, data.size - hdr)
                if (enqueuePlayback(sender, pcm)) emitRxSpeaker(sender, ch, pcm)
            } else if (canIndicate(sender, ch, tag)) {
                emitRxSpeaker(sender, ch, decodeFramedAdpcm(data, hdr, data.size - hdr))
            }
        }
        // Also from our own name: a second phone on this account must be detected. Our own echoes fail markSeen.
        if (type == 0x03.toByte() && data.size > hdr) {
            val json = String(data, hdr, data.size - hdr, Charsets.UTF_8)
            val m = Arguments.createMap(); m.putString("sender", sender); m.putString("json", json)
            emit("MeshControlMessage", m)
        }
        if (ttl > 1) { val rel = data.copyOf(); rel[1] = (ttl - 1).toByte(); floodPacket(rel, srcAddr) }
    }

    private fun sendHelloNow() {
        if (!running) return
        val pid = newPid(); markSeen(pid)
        val body = utf8Prefix(myBestParent, 24)
        floodPacket(buildPacket(0x01, MAX_TTL, pid, endpointName.startsWith("GW:"), endpointName, activeChannel, body))
    }

    private fun sendVoiceFrame(adpcm: ByteArray) {
        if (!running) return
        val pid = newPid(); markSeen(pid)
        emitStat("tx")
        val pkt = buildPacket(TYPE_VOICE, MAX_TTL, pid, endpointName.startsWith("GW:"), endpointName, activeChannel, adpcm,
                              txFlags, pinTagOf(activeChannel))
        floodPacket(pkt)
        if (tapLocal) tap("local", activeChannel, endpointName, pkt)
    }

    // ───────────────────────────── WAN bridge (bleHandler) ─────────────────────────────
    // Whole voice packets cross LiveKit data channels with their original pid, so a frame that arrives over both
    // BLE and WAN, or through two gateways, is dropped by markSeen like any other duplicate.
    private class TapBuf { val out = java.io.ByteArrayOutputStream(); var n = 0; var scheduled = false }
    private val taps = HashMap<String, TapBuf>()

    private fun tap(kind: String, ch: String, sender: String, pkt: ByteArray) {
        if (pkt.size > 255) return
        val key = "$kind|$ch|$sender"
        val b = taps.getOrPut(key) { TapBuf() }
        b.out.write(pkt.size); b.out.write(pkt, 0, pkt.size); b.n++
        if (b.n >= TAP_BATCH) { flushTap(key, kind, ch, sender); return }
        if (b.scheduled) return
        b.scheduled = true
        postSession(TAP_FLUSH_MS) { b.scheduled = false; if (taps[key] === b) flushTap(key, kind, ch, sender) }
    }

    private fun flushTap(key: String, kind: String, ch: String, sender: String) {
        val b = taps.remove(key) ?: return
        val m = Arguments.createMap()
        m.putString("kind", kind); m.putString("channel", ch); m.putString("sender", sender)
        m.putString("data", Base64.encodeToString(b.out.toByteArray(), Base64.NO_WRAP))
        emit("MeshVoiceTap", m)
    }

    /** The channel always comes from the LiveKit room, never from the packet a remote client sent. The room checked
     *  the PIN, so the frame's own tag is ignored and it goes onto BLE with ours for that channel. */
    private fun injectOne(p: ByteArray, channel: String, play: Boolean, flood: Boolean) {
        if (p.size < 10 || !isVoice(p[0])) return
        val pid = ((p[2].toInt() and 0xFF) shl 24) or ((p[3].toInt() and 0xFF) shl 16) or
                  ((p[4].toInt() and 0xFF) shl 8) or (p[5].toInt() and 0xFF)
        val sLen = p[8].toInt() and 0xFF
        if (sLen > 24 || p.size < 10 + sLen) return
        val sender = String(p, 9, sLen, Charsets.UTF_8)
        val hdr = 10 + sLen + (p[9 + sLen].toInt() and 0xFF) + (if (p[0] == TYPE_VOICE_PIN) PIN_TAG_LEN else 0)
        if (p.size <= hdr + 3 || p.size - hdr > MAX_VOICE_BODY || sender.isEmpty() || isSelf(sender) || !markSeen(pid)) return
        val tag = pinTagOf(channel)
        if (play && !wanMuted) {
            if (shouldPlay(sender, wireName(channel), tag)) {
                emitStat("rx")
                val pcm = decodeFramedAdpcm(p, hdr, p.size - hdr)
                if (enqueuePlayback(sender, pcm)) emitRxSpeaker(sender, channel, pcm)
            } else if (canIndicate(sender, wireName(channel), tag)) {
                emitRxSpeaker(sender, channel, decodeFramedAdpcm(p, hdr, p.size - hdr))
            }
        }
        if (flood) floodPacket(buildPacket(TYPE_VOICE, MAX_TTL, pid, false, sender, channel, p.copyOfRange(hdr, p.size), FLAG_WAN, tag))
    }

    // ───────────────────────────── Per-link write queue (bleHandler) ─────────────────────────────
    private fun enqueue(link: Link, pkt: ByteArray) {
        // Only hellos are rate-limited: a dropped 0x03 is a lost login, sign-up or proxy request.
        val isHello = pkt[0] == 0x01.toByte()
        val now = SystemClock.uptimeMillis()
        if (isHello) {
            val until = ctrlUntil[link.key] ?: 0L
            if (now < until) return
            ctrlUntil[link.key] = now + CTRL_GAP_MS
        }
        if (pkt.size > link.mtu - 3) {
            if (!link.mtuLogged) { link.mtuLogged = true; emitLog("WARN", "Link", "${link.key} mtu=${link.mtu} too small for ${pkt.size}B; dropping") }
            return
        }
        while (link.q.size >= LINK_Q_MAX) link.q.removeFirst()   // drop oldest, keep latency bounded
        link.q.addLast(pkt)
        pump(link)
    }

    private enum class Tx { SENT, BUSY, FAIL }

    private fun pump(link: Link) {
        if (!isLinkLive(link)) return
        val now = SystemClock.uptimeMillis()
        if (link.busy) {
            if (now - link.busySince < LINK_BUSY_TIMEOUT_MS) return
            link.busy = false   // completion callback lost — recover
        }
        while (!link.busy && link.q.isNotEmpty()) {
            when (transmit(link, link.q.first())) {
                Tx.SENT -> { link.q.removeFirst(); link.busy = true; link.busySince = now; link.retries = 0 }
                Tx.BUSY -> {
                    if (++link.retries > LINK_MAX_RETRIES) { link.q.removeFirst(); link.retries = 0; continue }
                    if (!link.retryPending) {
                        link.retryPending = true
                        postSession(5) { link.retryPending = false; pump(link) }
                    }
                    return
                }
                Tx.FAIL -> { link.q.removeFirst(); link.retries = 0 }
            }
        }
    }

    private fun onLinkSent(link: Link?) {
        if (link == null) return
        link.busy = false; pump(link)
    }

    private fun isLinkLive(link: Link): Boolean =
        if (link.isClient) clientLinks[link.addr] === link else serverLinks[link.addr] === link

    @Suppress("DEPRECATION")
    private fun transmit(link: Link, pkt: ByteArray): Tx = try {
        if (link.isClient) {
            val g = link.gatt; val c = link.char
            if (g == null || c == null) Tx.FAIL
            else if (Build.VERSION.SDK_INT >= 33) {
                if (g.writeCharacteristic(c, pkt, BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE) == STATUS_SUCCESS) Tx.SENT else Tx.BUSY
            } else {
                c.writeType = BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE; c.value = pkt
                if (g.writeCharacteristic(c)) Tx.SENT else Tx.BUSY
            }
        } else {
            val s = gattServer; val c = meshChar; val d = link.device
            if (s == null || c == null || d == null) Tx.FAIL
            else if (Build.VERSION.SDK_INT >= 33) {
                if (s.notifyCharacteristicChanged(d, c, false, pkt) == STATUS_SUCCESS) Tx.SENT else Tx.BUSY
            } else {
                c.value = pkt
                if (s.notifyCharacteristicChanged(d, c, false)) Tx.SENT else Tx.BUSY
            }
        }
    } catch (e: Exception) { Tx.FAIL }

    // ───────────────────────────── Coded PHY upgrade (adaptive S8 / S2) ─────────────────────────────
    /**
     * Pure relay (no channel): S8 (125 kbps) — maximum link budget for long single hops.
     * Active channel user:      S2 (250 kbps) — throughput headroom for own voice + relaying.
     * A 141 B voice frame @ 50 pkt/s already fills ~half an S8 link, so active users prefer S2.
     */
    private fun desiredCodedOption(): Int =
        if (activeChannel.isEmpty()) BluetoothDevice.PHY_OPTION_S8 else BluetoothDevice.PHY_OPTION_S2
    private fun optName(o: Int) = when (o) { BluetoothDevice.PHY_OPTION_S8 -> "S8"; BluetoothDevice.PHY_OPTION_S2 -> "S2"; else -> "any" }

    private fun requestCodedPhy(g: BluetoothGatt?, d: BluetoothDevice?) {
        if (!codedPhy || Build.VERSION.SDK_INT < 26) return
        try {
            // Masks, not PHY ids. A peer without Coded support (e.g. iOS) rejects / ignores the
            // request and the link stays on LE 1M.
            if (g != null) g.setPreferredPhy(BluetoothDevice.PHY_LE_CODED_MASK, BluetoothDevice.PHY_LE_CODED_MASK, codedOption)
            else if (d != null) gattServer?.setPreferredPhy(d, BluetoothDevice.PHY_LE_CODED_MASK, BluetoothDevice.PHY_LE_CODED_MASK, codedOption)
        } catch (e: Exception) { emitLog("WARN", "PHY", "setPreferredPhy err: ${e.message}") }
    }

    /** bleHandler: re-evaluate S8/S2 and re-apply to every live link if it changed. */
    private fun updateCodedOption(reason: String) {
        if (!running || !codedPhy) return
        val want = desiredCodedOption()
        if (want == codedOption) return
        codedOption = want
        var n = 0
        for (l in clientLinks.values) l.gatt?.let { requestCodedPhy(it, null); n++ }
        for (l in serverLinks.values) l.device?.let { requestCodedPhy(null, it); n++ }
        emitLog("BLE", "PHY", "coded option -> ${optName(want)} ($reason) re-applied to $n links")
    }
    private fun phyName(p: Int) = when (p) { 1 -> "1M"; 2 -> "2M"; 3 -> "Coded"; else -> "?$p" }

    // ───────────────────────────── GATT server (peripheral role) ─────────────────────────────
    private val gattServerCb = object : BluetoothGattServerCallback() {
        override fun onServiceAdded(status: Int, service: BluetoothGattService) = onBle {
            emitLog("BLE", "Periph", "service added status=$status")
            if (running && shouldAdvertise && status == BluetoothGatt.GATT_SUCCESS) startAdvertising()
        }
        override fun onConnectionStateChange(d: BluetoothDevice, status: Int, ns: Int) = onBle {
            val addr = d.address
            if (ns == BluetoothProfile.STATE_CONNECTED) {
                if (!running) return@onBle
                val l = Link(addr, false); l.device = d; serverLinks[addr] = l
                emitLog("BLE", "Periph", "central connected ${addr.takeLast(5)}${if (codedPhy) " req Coded ${optName(codedOption)}" else ""}")
                requestCodedPhy(null, d)
                if (Build.VERSION.SDK_INT >= 26) try { gattServer?.readPhy(d) } catch (_: Exception) {}
            } else if (ns == BluetoothProfile.STATE_DISCONNECTED) {
                serverLinks.remove(addr); subscribedAddrs.remove(addr); ctrlUntil.remove("S:$addr"); refreshLinks()
                emitLog("BLE", "Periph", "central disconnected ${addr.takeLast(5)} status=$status")
            }
        }
        override fun onMtuChanged(d: BluetoothDevice, mtu: Int) = onBle {
            serverLinks[d.address]?.let { it.mtu = mtu; it.mtuLogged = false }
            emitLog("BLE", "Periph", "mtu ${d.address.takeLast(5)}=$mtu")
        }
        override fun onPhyUpdate(d: BluetoothDevice, txPhy: Int, rxPhy: Int, status: Int) = onBle {
            emitLog("BLE", "PHY", "srv ${d.address.takeLast(5)} tx=${phyName(txPhy)} rx=${phyName(rxPhy)} st=$status")
        }
        override fun onPhyRead(d: BluetoothDevice, txPhy: Int, rxPhy: Int, status: Int) = onBle {
            emitLog("BLE", "PHY", "srv read ${d.address.takeLast(5)} tx=${phyName(txPhy)} rx=${phyName(rxPhy)} st=$status")
        }
        override fun onNotificationSent(d: BluetoothDevice, status: Int) = onBle { onLinkSent(serverLinks[d.address]) }
        override fun onCharacteristicReadRequest(d: BluetoothDevice, reqId: Int, off: Int, c: BluetoothGattCharacteristic) {
            try { gattServer?.sendResponse(d, reqId, BluetoothGatt.GATT_SUCCESS, 0, ByteArray(0)) } catch (_: Exception) {}
        }
        override fun onCharacteristicWriteRequest(d: BluetoothDevice, reqId: Int, c: BluetoothGattCharacteristic,
                                                  pw: Boolean, rn: Boolean, off: Int, v: ByteArray?) {
            if (rn) try { gattServer?.sendResponse(d, reqId, BluetoothGatt.GATT_SUCCESS, 0, null) } catch (_: Exception) {}
            val copy = v?.copyOf() ?: return
            onBle { handlePacket(copy, d.address) }
        }
        override fun onDescriptorReadRequest(d: BluetoothDevice, reqId: Int, off: Int, desc: BluetoothGattDescriptor) {
            val on = subscribedAddrs.contains(d.address)
            val v = if (on) BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE else BluetoothGattDescriptor.DISABLE_NOTIFICATION_VALUE
            try { gattServer?.sendResponse(d, reqId, BluetoothGatt.GATT_SUCCESS, 0, v) } catch (_: Exception) {}
        }
        override fun onDescriptorWriteRequest(d: BluetoothDevice, reqId: Int, desc: BluetoothGattDescriptor,
                                              pw: Boolean, rn: Boolean, off: Int, v: ByteArray?) {
            if (rn) try { gattServer?.sendResponse(d, reqId, BluetoothGatt.GATT_SUCCESS, 0, null) } catch (_: Exception) {}
            if (desc.uuid != CCCD_UUID) return
            val enable = v != null && v.isNotEmpty() && (v[0].toInt() and 0x01) != 0
            if (enable) subscribedAddrs.add(d.address) else subscribedAddrs.remove(d.address)
            onBle {
                val l = serverLinks[d.address] ?: Link(d.address, false).also { it.device = d; serverLinks[d.address] = it }
                l.ready = enable; refreshLinks()
                emitLog("BLE", "Periph", "${if (enable) "subscribed" else "unsubscribed"} ${d.address.takeLast(5)}")
                if (enable) sendHelloNow() else { l.q.clear(); ctrlUntil.remove(l.key) }
            }
        }
    }

    private val advCb = object : AdvertiseCallback() {
        override fun onStartSuccess(settingsInEffect: AdvertiseSettings) { emitLog("BLE", "Periph", "advertising (LE 1M legacy) tag=${tagHex(nodeTag)}") }
        override fun onStartFailure(errorCode: Int) { emitLog("ERR", "Periph", "advertise failed code=$errorCode") }
    }

    /** Secondary connectable extended advertisement on LE Coded (primary + secondary PHY). API 26+. */
    private val extAdvCb: Any? = if (Build.VERSION.SDK_INT >= 26) object : AdvertisingSetCallback() {
        override fun onAdvertisingSetStarted(set: AdvertisingSet?, txPower: Int, status: Int) {
            if (status == ADVERTISE_SUCCESS) emitLog("BLE", "Periph", "advertising (LE Coded extended) txPower=${txPower}dBm")
            else emitLog("WARN", "Periph", "Coded ext adv failed status=$status (1M legacy still active)")
        }
        override fun onAdvertisingSetStopped(set: AdvertisingSet?) { emitLog("BLE", "Periph", "Coded ext adv stopped") }
    } else null

    private fun tagHex(t: Int) = String.format("%08x", t)
    private fun tagBytes(): ByteArray = byteArrayOf((nodeTag ushr 24).toByte(), (nodeTag ushr 16).toByte(), (nodeTag ushr 8).toByte(), nodeTag.toByte())

    private fun startAdvertising() {
        val adv = btAdapter?.bluetoothLeAdvertiser ?: run { emitLog("ERR", "Periph", "no advertiser"); return }
        advertiser = adv
        // flags(3) + UUID128(18) + mfg(2+2+4) = 29 B <= 31 B legacy limit.
        val data = AdvertiseData.Builder().setIncludeDeviceName(false).setIncludeTxPowerLevel(false)
            .addServiceUuid(ParcelUuid(SERVICE_UUID)).addManufacturerData(MFG_ID, tagBytes()).build()
        try {
            // Legacy advertising is always LE 1M: discoverable by iOS and every Android device.
            adv.startAdvertising(
                AdvertiseSettings.Builder().setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
                    .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_HIGH).setConnectable(true).setTimeout(0).build(),
                data, advCb)
        } catch (e: Exception) { emitLog("ERR", "Periph", "advertise err: ${e.message}") }
        startCodedAdvertising(adv, data)
    }

    private fun startCodedAdvertising(adv: BluetoothLeAdvertiser, data: AdvertiseData) {
        if (Build.VERSION.SDK_INT < 26 || !codedPhy) return
        val a = btAdapter ?: return
        if (!a.isLeExtendedAdvertisingSupported) { emitLog("BLE", "Periph", "Coded ext adv unsupported (1M only)"); return }
        try {
            // Extended connectable advertisements cannot also be scannable.
            val params = AdvertisingSetParameters.Builder()
                .setLegacyMode(false).setConnectable(true).setScannable(false)
                .setPrimaryPhy(BluetoothDevice.PHY_LE_CODED).setSecondaryPhy(BluetoothDevice.PHY_LE_CODED)
                .setInterval(AdvertisingSetParameters.INTERVAL_LOW)
                .setTxPowerLevel(AdvertisingSetParameters.TX_POWER_HIGH).build()
            adv.startAdvertisingSet(params, data, null, null, null, extAdvCb as AdvertisingSetCallback)
            extAdvStarted = true
        } catch (e: Exception) { emitLog("WARN", "Periph", "Coded ext adv err: ${e.message} (1M legacy still active)") }
    }

    private fun startScan() {
        val sb = ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
            .setCallbackType(ScanSettings.CALLBACK_TYPE_ALL_MATCHES).setReportDelay(0)
        if (Build.VERSION.SDK_INT >= 26 && codedPhy) {
            // Non-legacy scan reports both legacy 1M and extended (Coded) advertisements.
            sb.setLegacy(false).setPhy(ScanSettings.PHY_LE_ALL_SUPPORTED)
        }
        scanner?.startScan(listOf(ScanFilter.Builder().setServiceUuid(ParcelUuid(SERVICE_UUID)).build()), sb.build(), scanCb)
    }

    // ───────────────────────────── Radio / network changes (bleHandler) ─────────────────────────────
    private var radioAt = 0L; private var radioPending = false

    /** Renews advertising and scanning, which some phones stall when Wi-Fi goes off. GATT links stay up, and the
     *  unchanged node tag keeps peers from linking twice. Calls close together collapse into one restart. */
    private fun restartRadio(why: String) {
        if (!running || radioPending) return
        radioPending = true
        postSession(maxOf(300L, radioAt + RADIO_GAP_MS - SystemClock.uptimeMillis())) {
            emitLog("BLE", "Node", "restart advertising + scan ($why)")
            stopCodedAdvertising()
            try { advertiser?.stopAdvertising(advCb) } catch (_: Exception) {}
            try { scanner?.stopScan(scanCb) } catch (_: Exception) {}
            postSession(250) {
                radioPending = false; radioAt = SystemClock.uptimeMillis()
                try { startScan() } catch (e: Exception) { emitLog("ERR", "Central", "scan restart err: ${e.message}") }
                if (shouldAdvertise) startAdvertising()
            }
        }
    }

    private class NodeConfig(val name: String, val advertise: Boolean, val discover: Boolean)
    /** Node to start once Bluetooth is back (airplane mode switches it off together with Wi-Fi and mobile data). */
    private var resumeNode: NodeConfig? = null

    private val btReceiver = object : BroadcastReceiver() {
        override fun onReceive(c: Context?, i: Intent?) {
            when (i?.getIntExtra(BluetoothAdapter.EXTRA_STATE, -1)) {
                BluetoothAdapter.STATE_TURNING_OFF, BluetoothAdapter.STATE_OFF -> if (running) {
                    emitLog("WARN", "Node", "Bluetooth off, node paused")
                    resumeNode = NodeConfig(endpointName, shouldAdvertise, scanner != null)
                    stopInternal(); emitPeers()
                }
                BluetoothAdapter.STATE_ON -> resumeNode?.let { n ->
                    emitLog("BLE", "Node", "Bluetooth on, resuming ${n.name}")
                    try { startNode(n) } catch (_: Exception) {}
                }
            }
        }
    }

    private var online = true; private var netSerial = 0; private var lastNetwork: Network? = null
    private val netCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = onBle {
            netSerial++
            if (lastNetwork != null && lastNetwork != network) restartRadio("network changed")
            lastNetwork = network
            if (!online) { online = true; emitNetwork() }
        }
        override fun onLost(network: Network) = onBle {
            val serial = ++netSerial
            bleHandler.postDelayed({
                if (serial == netSerial) { online = false; emitNetwork(); restartRadio("network lost") }
            }, NET_LOST_MS)
            Unit
        }
    }
    private fun emitNetwork() {
        val m = Arguments.createMap(); m.putBoolean("online", online); emit("MeshNetworkChanged", m)
    }

    private var watching = false
    private fun watchSystem() {
        if (watching) return
        watching = true
        try { reactCtx.registerReceiver(btReceiver, IntentFilter(BluetoothAdapter.ACTION_STATE_CHANGED), null, bleHandler) }
        catch (e: Exception) { emitLog("WARN", "Node", "no Bluetooth state events: ${e.message}") }
        try { (reactCtx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager).registerDefaultNetworkCallback(netCallback) }
        catch (e: Exception) { emitLog("WARN", "Node", "no network events: ${e.message}") }
    }
    private fun unwatchSystem() {
        if (!watching) return
        watching = false
        try { reactCtx.unregisterReceiver(btReceiver) } catch (_: Exception) {}
        try { (reactCtx.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager).unregisterNetworkCallback(netCallback) } catch (_: Exception) {}
    }

    private fun stopCodedAdvertising() {
        if (!extAdvStarted || Build.VERSION.SDK_INT < 26) return
        extAdvStarted = false
        try { advertiser?.stopAdvertisingSet(extAdvCb as AdvertisingSetCallback) } catch (_: Exception) {}
    }

    // ───────────────────────────── GATT client (central role) ─────────────────────────────
    private val scanCb = object : ScanCallback() {
        override fun onScanResult(cbType: Int, res: ScanResult) {
            val dev = res.device ?: return; val rssi = res.rssi
            val phy = if (Build.VERSION.SDK_INT >= 26) res.primaryPhy else BluetoothDevice.PHY_LE_1M
            val t = res.scanRecord?.getManufacturerSpecificData(MFG_ID)?.takeIf { it.size >= 4 }?.let {
                ((it[0].toInt() and 0xFF) shl 24) or ((it[1].toInt() and 0xFF) shl 16) or
                ((it[2].toInt() and 0xFF) shl 8) or (it[3].toInt() and 0xFF)
            }
            onBle { onDiscovered(dev, rssi, phy, t) }
        }
        override fun onBatchScanResults(results: MutableList<ScanResult>) {
            for (r in results) onScanResult(ScanSettings.CALLBACK_TYPE_ALL_MATCHES, r)
        }
        override fun onScanFailed(errorCode: Int) { emitLog("ERR", "Central", "scan failed code=$errorCode") }
    }

    private fun onDiscovered(dev: BluetoothDevice, rssi: Int, primaryPhy: Int, tag: Int?) {
        if (!running) return
        val addr = dev.address ?: return
        addrRssi[addr] = rssi
        if (clientLinks.containsKey(addr)) return
        if (serverLinks[addr]?.ready == true) return   // already linked both ways via its client role
        if (tag != null) {
            if (tag == nodeTag) return                  // our own Coded/1M advert seen under another address
            val other = tagToAddr[tag]
            if (other != null && other != addr && clientLinks.containsKey(other)) return  // same node, other adv set
        }
        val viaCoded = primaryPhy == BluetoothDevice.PHY_LE_CODED
        emitLog("BLE", "Central", "discovered ${addr.takeLast(5)} rssi=$rssi adv=${phyName(primaryPhy)}${tag?.let { " tag=${tagHex(it)}" } ?: ""}")
        val link = Link(addr, true); link.tag = tag; clientLinks[addr] = link
        if (tag != null) tagToAddr[tag] = addr
        val cb = makeGattCallback(link)
        // Found via a Coded advertisement → allow initiating on Coded (1M may be out of range).
        val connMask = if (viaCoded) (BluetoothDevice.PHY_LE_1M_MASK or BluetoothDevice.PHY_LE_CODED_MASK) else BluetoothDevice.PHY_LE_1M_MASK
        link.gatt = try {
            if (Build.VERSION.SDK_INT >= 26)
                dev.connectGatt(reactCtx, false, cb, BluetoothDevice.TRANSPORT_LE, connMask, bleHandler)
            else dev.connectGatt(reactCtx, false, cb, BluetoothDevice.TRANSPORT_LE)
        } catch (e: Exception) { emitLog("ERR", "Central", "connect err: ${e.message}"); null }
        if (link.gatt == null) { clientLinks.remove(addr); if (tag != null && tagToAddr[tag] == addr) tagToAddr.remove(tag); return }
        postSession(CONNECT_TIMEOUT_MS) {
            if (clientLinks[addr] === link && !link.ready) {
                emitLog("WARN", "Central", "connect timeout ${addr.takeLast(5)}")
                dropClient(link)
            }
        }
    }

    private fun dropClient(link: Link) {
        if (clientLinks[link.addr] === link) clientLinks.remove(link.addr)
        link.tag?.let { if (tagToAddr[it] == link.addr) tagToAddr.remove(it) }
        ctrlUntil.remove(link.key); link.q.clear(); refreshLinks()
        try { link.gatt?.disconnect() } catch (_: Exception) {}
        try { link.gatt?.close() } catch (_: Exception) {}
    }

    private fun makeGattCallback(link: Link) = object : BluetoothGattCallback() {
        private fun live(g: BluetoothGatt): Boolean {
            if (clientLinks[link.addr] === link && running) return true
            try { g.close() } catch (_: Exception) {}; return false
        }
        override fun onConnectionStateChange(g: BluetoothGatt, status: Int, ns: Int) = onBle {
            if (ns == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS) {
                if (!live(g)) return@onBle
                emitLog("BLE", "Central", "connected ${link.addr.takeLast(5)}${if (codedPhy) " req Coded ${optName(codedOption)}" else ""}")
                g.requestConnectionPriority(BluetoothGatt.CONNECTION_PRIORITY_HIGH)
                requestCodedPhy(g, null)
                if (Build.VERSION.SDK_INT >= 26) try { g.readPhy() } catch (_: Exception) {}
                if (!g.requestMtu(REQ_MTU)) g.discoverServices()
            } else {
                emitLog("BLE", "Central", "disconnected ${link.addr.takeLast(5)} status=$status")
                dropClient(link)
            }
        }
        override fun onMtuChanged(g: BluetoothGatt, mtu: Int, status: Int) = onBle {
            if (!live(g)) return@onBle
            if (status == BluetoothGatt.GATT_SUCCESS) link.mtu = mtu
            emitLog("BLE", "Central", "mtu ${link.addr.takeLast(5)}=$mtu")
            if (link.char == null) g.discoverServices()
        }
        override fun onPhyUpdate(g: BluetoothGatt, txPhy: Int, rxPhy: Int, status: Int) = onBle {
            emitLog("BLE", "PHY", "cli ${link.addr.takeLast(5)} tx=${phyName(txPhy)} rx=${phyName(rxPhy)} st=$status")
        }
        override fun onPhyRead(g: BluetoothGatt, txPhy: Int, rxPhy: Int, status: Int) = onBle {
            emitLog("BLE", "PHY", "cli read ${link.addr.takeLast(5)} tx=${phyName(txPhy)} rx=${phyName(rxPhy)} st=$status")
        }
        @Suppress("DEPRECATION")
        override fun onServicesDiscovered(g: BluetoothGatt, status: Int) = onBle {
            if (!live(g)) return@onBle
            val c = g.getService(SERVICE_UUID)?.getCharacteristic(CHAR_UUID)
            if (c == null) { emitLog("WARN", "Central", "no mesh char on ${link.addr.takeLast(5)}"); dropClient(link); return@onBle }
            link.char = c
            g.setCharacteristicNotification(c, true)
            val cccd = c.getDescriptor(CCCD_UUID) ?: run { dropClient(link); return@onBle }
            val ok = if (Build.VERSION.SDK_INT >= 33)
                g.writeDescriptor(cccd, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE) == STATUS_SUCCESS
            else { cccd.value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE; g.writeDescriptor(cccd) }
            if (!ok) { emitLog("ERR", "Central", "CCCD write failed"); dropClient(link) }
        }
        override fun onDescriptorWrite(g: BluetoothGatt, d: BluetoothGattDescriptor, status: Int) = onBle {
            if (!live(g)) return@onBle
            emitLog("BLE", "Central", "notify=${status == BluetoothGatt.GATT_SUCCESS} ${link.addr.takeLast(5)}")
            if (status == BluetoothGatt.GATT_SUCCESS) { link.ready = true; refreshLinks(); sendHelloNow() } else dropClient(link)
        }
        override fun onCharacteristicWrite(g: BluetoothGatt, c: BluetoothGattCharacteristic, status: Int) = onBle {
            if (clientLinks[link.addr] === link) onLinkSent(link)
        }
        override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic, v: ByteArray) {
            val copy = v.copyOf(); onBle { if (clientLinks[link.addr] === link) handlePacket(copy, link.addr) }
        }
        @Deprecated("Deprecated in Java")
        @Suppress("DEPRECATION")
        override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic) {
            val copy = c.value?.copyOf() ?: return
            onBle { if (clientLinks[link.addr] === link) handlePacket(copy, link.addr) }
        }
    }

    // ───────────────────────────── Audio ─────────────────────────────
    /** False when the frame was not queued (empty, or too many talkers at once). */
    private fun enqueuePlayback(sender: String, samples: ShortArray): Boolean {
        if (samples.isEmpty()) return false
        val now = SystemClock.uptimeMillis()
        rxLock.withLock {
            var st = streams[sender]
            if (st == null) {
                if (streams.size >= MAX_STREAMS) streams.values.removeAll { it.q.isEmpty() && now - it.lastAt > STREAM_IDLE_MS }
                if (streams.size >= MAX_STREAMS) return false
                st = RxStream(); streams[sender] = st
            }
            if (st.q.isEmpty()) st.firstAt = now
            st.q.addLast(samples); st.lastAt = now
            if (st.q.size > JITTER_MAX) while (st.q.size > JITTER_PREBUFFER) st.q.removeFirst()
            rxCond.signal()
        }
        return true
    }

    /** Caller holds rxLock. Pulls one 20 ms frame from every playing talker and mixes them; null = silence. */
    private fun mixNext(now: Long): ShortArray? {
        var mix: IntArray? = null
        val iter = streams.values.iterator()
        while (iter.hasNext()) {
            val st = iter.next()
            if (st.q.isEmpty()) {
                st.buffering = true
                if (now - st.lastAt > STREAM_IDLE_MS) iter.remove()
                continue
            }
            if (st.buffering) {
                if (st.q.size < JITTER_PREBUFFER && now - st.firstAt < JITTER_FLUSH_MS) continue
                st.buffering = false
            }
            val f = st.q.removeFirst()
            val m = mix ?: IntArray(FRAME_SAMPLES).also { a -> mix = a }
            for (i in 0 until minOf(f.size, FRAME_SAMPLES)) m[i] += f[i].toInt()
        }
        val m = mix ?: return null
        return ShortArray(FRAME_SAMPLES) { i -> m[i].coerceIn(-32768, 32767).toShort() }
    }

    private fun startAudioThreads(gen: Int) {
        playThread = Thread({ playbackLoop(gen) }, "mesh-play").apply { priority = Thread.MAX_PRIORITY; start() }
        micThread = Thread({ captureLoop(gen) }, "mesh-mic").apply { priority = Thread.MAX_PRIORITY; start() }
    }

    private fun stopAudioThreads() {
        rxLock.withLock { streams.clear(); rxCond.signalAll() }
        for (t in listOf(micThread, playThread)) { try { t?.join(400) } catch (_: Exception) {} }
        micThread = null; playThread = null
    }

    private fun alive(gen: Int) = running && gen == generation

    private fun newPlaybackTrack(): AudioTrack {
        val minBuf = AudioTrack.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
        // Same usage as WebRTC (voice communication): USAGE_MEDIA was ducked in MODE_IN_COMMUNICATION,
        // ignored the speaker/earpiece/Bluetooth choice and was invisible to the echo canceller.
        // Routing belongs to LiveKit's AudioSwitch, so no setPreferredDevice here.
        val t = AudioTrack.Builder()
            .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
            .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setSampleRate(SAMPLE_RATE).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
            .setBufferSizeInBytes(maxOf(minBuf * 2, FRAME_SAMPLES * 2 * 4)).setTransferMode(AudioTrack.MODE_STREAM).build()
        emitLog("BLE", "Audio", "playback ready 8kHz minBuf=$minBuf")
        return t
    }

    /** While anyone is talking we write one frame (mix or silence) per slot and let the blocking write
     *  pace us at the hardware clock, so BLE jitter is absorbed by the jitter buffers, not by underruns. */
    private fun playbackLoop(gen: Int) {
        Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
        var track: AudioTrack? = null
        val silence = ShortArray(FRAME_SAMPLES)
        var lastVoice = 0L
        fun close() {
            val t = track ?: return
            track = null
            try { t.pause(); t.flush(); t.stop() } catch (_: Exception) {}
            try { t.release() } catch (_: Exception) {}
        }
        try {
            while (alive(gen)) {
                try {
                    val idleMs = SystemClock.uptimeMillis() - lastVoice
                    val pending = rxLock.withLock {
                        if (idleMs > 1000 && streams.values.none { it.q.isNotEmpty() }) rxCond.await(250, TimeUnit.MILLISECONDS)
                        streams.values.any { it.q.isNotEmpty() }
                    }
                    if (!pending && idleMs > 1000) {          // nobody talking: park the output
                        if (idleMs > 10_000) close()
                        else track?.let { if (it.playState == AudioTrack.PLAYSTATE_PLAYING) { it.pause(); it.flush() } }
                        continue
                    }
                    if (pending) lastVoice = SystemClock.uptimeMillis()
                    val t = track ?: newPlaybackTrack().also { track = it }
                    if (t.playState != AudioTrack.PLAYSTATE_PLAYING) t.play()
                    val out = rxLock.withLock { mixNext(SystemClock.uptimeMillis()) } ?: silence
                    if (out !== silence) {
                        var sum = 0.0
                        for (v in out) { val f = v.toDouble() / 32768.0; sum += f * f }
                        if (kotlin.math.sqrt(sum / out.size) >= RX_VOICE_RMS) lastRxAudioPlayedMs = SystemClock.uptimeMillis()
                    }
                    val n = t.write(out, 0, out.size)
                    if (n < 0) { emitLog("WARN", "Audio", "AudioTrack write=$n, reopening"); close(); Thread.sleep(50) }
                } catch (e: InterruptedException) {
                    return
                } catch (e: Exception) {
                    emitLog("ERR", "Audio", "playback err: ${e.message}, retrying"); close()
                    try { Thread.sleep(300) } catch (_: InterruptedException) { return }
                }
            }
        } finally { close() }
    }

    private fun openRecorder(rate: Int): AudioRecord? {
        val minBuf = AudioRecord.getMinBufferSize(rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
        if (minBuf <= 0) return null
        for (src in intArrayOf(MediaRecorder.AudioSource.VOICE_COMMUNICATION, MediaRecorder.AudioSource.MIC)) {
            try {
                val r = AudioRecord(src, rate, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(minBuf, rate / 10 * 2))
                if (r.state == AudioRecord.STATE_INITIALIZED) {
                    r.startRecording()
                    if (r.recordingState == AudioRecord.RECORDSTATE_RECORDING) return r
                }
                r.release()
            } catch (_: Exception) {}
        }
        return null
    }

    /** Single mic owner: while WebRTC records, share its samples; otherwise open our own AudioRecord.
     *  Two AudioRecords at different rates restart the input HAL (and starve it on emulators). */
    private fun captureLoop(gen: Int) {
        Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
        var rec: AudioRecord? = null; var recRate = CAPTURE_RATE
        var aec: AcousticEchoCanceler? = null; var ns: NoiseSuppressor? = null
        var rs = Resampler(CAPTURE_RATE)
        val inBuf = ShortArray(320)                         // 20 ms @ 16 kHz
        val frame = ShortArray(FRAME_SAMPLES); var fill = 0
        var lastFailLog = 0L; var wantSince = 0L; var lastGateEventAt = 0L; var fromWebRtc = false
        // Diagnostics for the last second (this thread only), see emitDiag.
        var dRec = 0; var dRecLive = 0; var dShared = 0; var dTx = 0; var dPeak = 0f; var dTotal = 0L
        var lastDiag = 0L; var micState = "idle"
        // TX noise gate (this thread only). Silence is not transmitted, over BLE or WAN.
        var gateWasOpen = false
        /** Runs one 20 ms frame through the gate and reports it to JS (at once on open/close, else every 100 ms), which
         *  gates the LiveKit track and draws the meter. While incoming voice plays (plus its tail) a new utterance must
         *  be louder, so a loudspeaker in the same room is not sent back. */
        fun txGateOpen(rms: Float, now: Long): Boolean {
            val db = 20.0 * kotlin.math.log10(maxOf(rms.toDouble(), 1e-6))
            val boost = if (now - lastRxAudioPlayedMs < RX_ECHO_TAIL_MS) RX_ECHO_BOOST_DB else 0.0
            val open = txGate.process(db, now, activeChannel, txTrimDb, boost)
            if (open != gateWasOpen || now - lastGateEventAt >= 100) {
                gateWasOpen = open; lastGateEventAt = now
                val m = Arguments.createMap()
                m.putBoolean("open", open); m.putDouble("db", db)
                m.putDouble("floorDb", txGate.floorDb); m.putDouble("thresholdDb", txGate.thresholdDb)
                emit("MeshTxGate", m)
            }
            return open
        }
        fun emitDiag(now: Long) {
            lastDiag = now
            val m = Arguments.createMap()
            m.putString("platform", "android")
            m.putString("engineState", micState)
            m.putString("source", when {
                !wantMic -> "idle"
                fromWebRtc -> "webrtc"
                rec != null -> "recorder"
                else -> "none"
            })
            m.putInt("micFramesCaptured", dRec); m.putInt("micLiveFrames", dRecLive)
            m.putInt("webRtcFrames", dRtcFrames.getAndSet(0)); m.putInt("webRtcUsed", dShared)
            m.putDouble("micFramesTotal", dTotal.toDouble()); m.putDouble("micRms", dPeak.toDouble())
            m.putInt("txFrames", dTx)
            m.putInt("rxVoiced", dRxVoiced.getAndSet(0)); m.putInt("rxSilent", dRxSilent.getAndSet(0))
            emit("MeshAudioDiag", m)
            dRec = 0; dRecLive = 0; dShared = 0; dTx = 0; dPeak = 0f
        }
        fun closeRec() {
            if (rec == null) return
            try { aec?.release() } catch (_: Exception) {}
            try { ns?.release() } catch (_: Exception) {}
            aec = null; ns = null
            try { rec?.stop() } catch (_: Exception) {}
            try { rec?.release() } catch (_: Exception) {}
            rec = null
        }
        fun feed(pcm: ShortArray, count: Int, rate: Int) {
            if (rs.inRate != rate) { rs = Resampler(rate); fill = 0 }
            val src = rs.process(pcm, count)
            var i = 0
            while (i < src.size) {
                val n = minOf(FRAME_SAMPLES - fill, src.size - i)
                System.arraycopy(src, i, frame, fill, n); fill += n; i += n
                if (fill < FRAME_SAMPLES) continue
                fill = 0
                if (loopbackActive) { enqueuePlayback("loopback", frame.copyOf()); continue }
                if (!micLive || activeChannel.isEmpty()) continue
                val now = SystemClock.uptimeMillis()
                var sum = 0.0
                for (k in 0 until FRAME_SAMPLES) { val f = frame[k].toDouble() / 32768.0; sum += f * f }
                val rms = kotlin.math.sqrt(sum / FRAME_SAMPLES).toFloat()
                if (rms > dPeak) dPeak = rms
                dTotal++
                if (!txGateOpen(rms, now)) continue
                dTx++
                val adpcm = encodeFramedAdpcm(frame, FRAME_SAMPLES)
                bleHandler.post { sendVoiceFrame(adpcm) }
            }
        }
        try {
            while (alive(gen)) {
                val tick = SystemClock.uptimeMillis()
                if (tick - lastDiag >= 1000) emitDiag(tick)
                val isGw = endpointName.startsWith("GW:")
                // A gateway with no mesh neighbours has nobody to send to: leave the mic to LiveKit.
                val shouldCapture = loopbackActive || (micLive && activeChannel.isNotEmpty() && (!isGw || readyLinks > 0 || tapLocal))
                // While LiveKit owns the mic its samples also run the gate, even with no mesh neighbour: JS gates the track by it.
                val micOn = micLive && activeChannel.isNotEmpty()
                wantMic = shouldCapture || micOn
                if (!shouldCapture && !(micOn && SystemClock.uptimeMillis() - webrtcMicAt < WEBRTC_MIC_FRESH_MS)) {
                    micState = "idle"
                    closeRec(); fill = 0; wantSince = 0L; webrtcMic.clear()
                    try { Thread.sleep(20) } catch (_: InterruptedException) { break }
                    continue
                }
                val now = SystemClock.uptimeMillis()
                if (wantSince == 0L) wantSince = now
                if (now - webrtcMicAt < WEBRTC_MIC_FRESH_MS) {
                    if (rec != null) { closeRec(); fill = 0 }
                    if (!fromWebRtc) { fromWebRtc = true; emitLog("BLE", "Audio", "mic shared from WebRTC") }
                    micState = "webrtc"
                    val c = try { webrtcMic.pollFirst(40, TimeUnit.MILLISECONDS) } catch (_: InterruptedException) { break }
                    if (c != null) { dShared++; feed(c.pcm, c.pcm.size, c.rate) }
                    continue
                }
                if (rec == null) {
                    if (isGw && !loopbackActive && now - wantSince < GW_MIC_GRACE_MS) {
                        micState = "gw-grace"
                        try { Thread.sleep(20) } catch (_: InterruptedException) { break }
                        continue
                    }
                    recRate = CAPTURE_RATE
                    val opened = openRecorder(CAPTURE_RATE) ?: openRecorder(SAMPLE_RATE).also { recRate = SAMPLE_RATE }
                    if (opened == null) {
                        micState = "unavailable"
                        if (now - lastFailLog > 5000) { lastFailLog = now; emitLog("ERR", "Audio", "AudioRecord unavailable (RECORD_AUDIO?)") }
                        try { Thread.sleep(500) } catch (_: InterruptedException) { break }
                        continue
                    }
                    rec = opened
                    try { if (AcousticEchoCanceler.isAvailable()) aec = AcousticEchoCanceler.create(opened.audioSessionId)?.also { it.enabled = true } } catch (_: Exception) {}
                    try { if (NoiseSuppressor.isAvailable()) ns = NoiseSuppressor.create(opened.audioSessionId)?.also { it.enabled = true } } catch (_: Exception) {}
                    rs = Resampler(recRate); fill = 0; fromWebRtc = false
                    micState = "recorder ${recRate}Hz aec=${aec != null} ns=${ns != null}"
                    emitLog("BLE", "Audio", "mic open ${recRate}Hz")
                }
                val want = if (recRate == CAPTURE_RATE) inBuf.size else FRAME_SAMPLES
                val read = try { rec?.read(inBuf, 0, want) ?: -1 } catch (_: Exception) { -1 }
                if (read <= 0) {
                    closeRec()
                    try { Thread.sleep(20) } catch (_: InterruptedException) { break }
                    continue
                }
                dRec++
                for (k in 0 until read) if (inBuf[k].toInt() != 0) { dRecLive++; break }
                feed(inBuf, read, recRate)
            }
        } finally { wantMic = false; closeRec() }
    }

    // ───────────────────────────── Lifecycle (bleHandler) ─────────────────────────────
    private fun setupBle(name: String, advertise: Boolean, discover: Boolean) {
        val mgr = reactCtx.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
            ?: throw IllegalStateException("Bluetooth unavailable")
        val adapter = mgr.adapter ?: throw IllegalStateException("Bluetooth unavailable")
        if (!adapter.isEnabled) throw IllegalStateException("Bluetooth is off")
        btAdapter = adapter; shouldAdvertise = advertise
        codedPhy = Build.VERSION.SDK_INT >= 26 && adapter.isLeCodedPhySupported
        codedOption = desiredCodedOption()
        nodeTag = newPid()
        tagToAddr.clear()
        val extAdv = Build.VERSION.SDK_INT >= 26 && adapter.isLeExtendedAdvertisingSupported
        emitLog("BLE", "Node", "start $name adv=$advertise scan=$discover codedPhy=$codedPhy extAdv=$extAdv" +
            (if (codedPhy) " coded=${optName(codedOption)}" else ""))

        val server = mgr.openGattServer(reactCtx, gattServerCb) ?: throw IllegalStateException("openGattServer failed")
        gattServer = server
        val ch = BluetoothGattCharacteristic(CHAR_UUID,
            BluetoothGattCharacteristic.PROPERTY_READ or BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE or BluetoothGattCharacteristic.PROPERTY_NOTIFY,
            BluetoothGattCharacteristic.PERMISSION_READ or BluetoothGattCharacteristic.PERMISSION_WRITE)
        ch.addDescriptor(BluetoothGattDescriptor(CCCD_UUID, BluetoothGattDescriptor.PERMISSION_WRITE or BluetoothGattDescriptor.PERMISSION_READ))
        val svc = BluetoothGattService(SERVICE_UUID, BluetoothGattService.SERVICE_TYPE_PRIMARY)
        svc.addCharacteristic(ch); meshChar = ch
        server.addService(svc)   // advertising starts in onServiceAdded

        if (discover) {
            scanner = adapter.bluetoothLeScanner
            startScan()
        }
        radioAt = SystemClock.uptimeMillis()

        val tick = object : Runnable {
            override fun run() {
                if (!running) return
                refreshLinks(); sendHelloNow(); emitPeers()
                val now = SystemClock.uptimeMillis()
                for (l in clientLinks.values.toList() + serverLinks.values.toList())
                    if (l.busy && now - l.busySince > LINK_BUSY_TIMEOUT_MS) { l.busy = false; pump(l) }
                if (now - radioAt > SCAN_MAX_MS) restartRadio("scan age")
                bleHandler.postAtTime(this, session, SystemClock.uptimeMillis() + HELLO_MS)
            }
        }
        bleHandler.postAtTime(tick, session, SystemClock.uptimeMillis() + HELLO_MS)
    }

    private fun tearDownBle() {
        bleHandler.removeCallbacksAndMessages(session)
        session = Any(); radioPending = false
        stopCodedAdvertising()
        try { advertiser?.stopAdvertising(advCb) } catch (_: Exception) {}; advertiser = null
        tagToAddr.clear()
        try { scanner?.stopScan(scanCb) } catch (_: Exception) {}; scanner = null
        for (l in clientLinks.values.toList()) dropClient(l)
        clientLinks.clear()
        val server = gattServer
        for (l in serverLinks.values) { try { l.device?.let { server?.cancelConnection(it) } } catch (_: Exception) {} }
        serverLinks.clear(); subscribedAddrs.clear()
        try { server?.clearServices() } catch (_: Exception) {}
        try { server?.close() } catch (_: Exception) {}
        gattServer = null; meshChar = null
        ctrlUntil.clear(); addrRssi.clear(); taps.clear(); rxSpeakerAt.clear(); rxFloor.clear(); readyLinks = 0
    }

    private fun stopInternal() {
        running = false; generation++
        tearDownBle()
        stopAudioThreads(); detachWebRtcMic()
        peers.clear(); seenIds.clear(); seenOrder.clear()
    }

    /** bleHandler. Throws if the radio cannot be used; the node then starts as soon as Bluetooth is switched on. */
    private fun startNode(n: NodeConfig) {
        if (running) stopInternal()
        resumeNode = n
        endpointName = n.name; previousName = ""
        peers.clear(); seenIds.clear(); seenOrder.clear(); myBestParent = ""; myGwHops = 255
        rxLock.withLock { streams.clear() }
        running = true
        val gen = ++generation
        try {
            setupBle(n.name, n.advertise, n.discover)
            attachWebRtcMic()
            startAudioThreads(gen)
            resumeNode = null
        } catch (e: Exception) {
            emitLog("ERR", "Node", "start failed: ${e.message}")
            stopInternal()
            throw e
        }
    }

    // ───────────────────────────── React methods ─────────────────────────────
    @ReactMethod
    fun startMeshNode(name: String, advertise: Boolean, discover: Boolean, promise: Promise) {
        bleHandler.post {
            watchSystem()
            if (running && name == endpointName) { promise.resolve(true); return@post }
            val sameUser = name.substringAfter(':') == endpointName.substringAfter(':')
            if (running && sameUser && advertise == shouldAdvertise && discover == (scanner != null)) {
                // GW <-> P2P is only a role change: keep GATT links, advertising and audio threads alive.
                emitLog("BLE", "Node", "role switch $endpointName -> $name (links kept)")
                previousName = endpointName; endpointName = name
                peers.remove(wireName(name)); myBestParent = ""; myGwHops = 255
                // Our name and role travel in hellos, not in the advertisement. Repeat it: a single unacknowledged
                // hello, or one swallowed by the rate limit, left peers with the stale role for seconds.
                ctrlUntil.clear(); sendHelloNow(); emitPeers()
                for (d in longArrayOf(200, 700)) postSession(d) { ctrlUntil.clear(); sendHelloNow() }
                restartRadio("role switch")
                promise.resolve(true); return@post
            }
            try {
                startNode(NodeConfig(name, advertise, discover))
                promise.resolve(true)
            } catch (e: Exception) {
                promise.reject("BLE_ERR", e.message ?: e.toString(), e)
            }
        }
    }

    @ReactMethod
    fun restartMeshRadio(p: Promise) {
        bleHandler.post { restartRadio("WAN lost"); p.resolve(true) }
    }

    @ReactMethod
    fun setActiveMeshChannel(ch: String, tx: Boolean, p: Promise) {
        activeChannel = ch; micLive = tx
        bleHandler.post {
            if (!tx) ctrlUntil.clear()
            updateCodedOption(if (ch.isEmpty()) "relay-only" else "channel '$ch'")
        }
        p.resolve(true)
    }

    /** listen: channels whose mesh audio may play. wan: "channel|identity" already audible through LiveKit. */
    @ReactMethod
    fun setMeshRxFilter(listen: ReadableArray, wan: ReadableArray, p: Promise) {
        val l = HashSet<String>(); val w = HashSet<String>()
        for (i in 0 until listen.size()) listen.getString(i)?.let { l.add(wireName(it).lowercase()) }
        for (i in 0 until wan.size()) wan.getString(i)?.let {
            val k = it.lastIndexOf('|')
            // Free accounts in LiveKit keep their P2P: name, so both spellings of the talker are the same voice.
            if (k > 0) for (role in arrayOf("GW:", "P2P:"))
                w.add("${wireName(it.substring(0, k)).lowercase()}|${wireName(role + it.substring(k + 1)).lowercase()}")
        }
        rxChannels = l; wanSpeakers = w
        p.resolve(true)
    }

    /** local: emit our own voice frames for remote bridges. mesh: channels whose BLE voice is emitted for uplink.
     *  muteWan: never play voice that came over WAN. noWan: ask gateways not to bridge our voice.
     *  flood: our voice is carried by a proxy, so relays must not narrow it to the gateway route. */
    @ReactMethod
    fun setWanBridge(local: Boolean, mesh: ReadableArray, muteWan: Boolean, noWan: Boolean, flood: Boolean, p: Promise) {
        val m = HashSet<String>()
        for (i in 0 until mesh.size()) mesh.getString(i)?.let { m.add(wireName(it).lowercase()) }
        tapLocal = local; tapMesh = m; wanMuted = muteWan
        txFlags = (if (noWan) FLAG_NO_WAN else 0) or (if (flood) FLAG_FLOOD else 0)
        p.resolve(true)
    }

    /** entries: "channel|tag" with tag as 8 hex digits, one per PIN-protected channel (src/mesh/pinTag.ts). */
    @ReactMethod
    fun setMeshPins(entries: ReadableArray, p: Promise) {
        val m = HashMap<String, Int>()
        for (i in 0 until entries.size()) entries.getString(i)?.let {
            val k = it.lastIndexOf('|')
            val tag = if (k > 0) it.substring(k + 1).toLongOrNull(16)?.toInt() ?: 0 else 0
            if (tag != 0) m[wireName(it.substring(0, k)).lowercase()] = tag
        }
        pinTags = m
        p.resolve(true)
    }

    /** data: base64 of [len][voice packet]... as produced by MeshVoiceTap on another phone. */
    @ReactMethod
    fun injectWanVoice(data: String, channel: String, play: Boolean, flood: Boolean) {
        val raw = try { Base64.decode(data, Base64.DEFAULT) } catch (_: IllegalArgumentException) { return }
        bleHandler.post {
            if (!running) return@post
            var o = 0
            while (o < raw.size) {
                val n = raw[o].toInt() and 0xFF
                if (n == 0 || o + 1 + n > raw.size) break
                injectOne(raw.copyOfRange(o + 1, o + 1 + n), channel, play, flood)
                o += 1 + n
            }
        }
    }

    @ReactMethod
    fun setMicSensitivityTrim(dbOffset: Double) {
        txTrimDb = if (dbOffset.isNaN()) 0.0 else dbOffset.coerceIn(-8.0, 8.0)
    }

    @ReactMethod
    fun startLoopbackTest(enabled: Boolean, p: Promise) {
        loopbackActive = enabled
        if (!enabled) rxLock.withLock { streams.remove("loopback") }
        p.resolve(true)
    }

    @ReactMethod
    fun sendControlMessage(json: String, p: Promise) {
        val body = json.toByteArray(Charsets.UTF_8)
        bleHandler.post {
            if (!running) { p.reject("MESH_ERR", "mesh not running"); return@post }
            val pid = newPid(); markSeen(pid)
            floodPacket(buildPacket(0x03, MAX_TTL, pid, endpointName.startsWith("GW:"), endpointName, activeChannel, body))
            p.resolve(true)
        }
    }

    @ReactMethod
    fun stopMeshNode(p: Promise) {
        bleHandler.post {
            micLive = false; loopbackActive = false; resumeNode = null
            stopInternal()
            emitPeers()
            p.resolve(true)
        }
    }

    override fun invalidate() {
        bleHandler.post { resumeNode = null; unwatchSystem(); stopInternal() }
        bleThread.quitSafely()
        super.invalidate()
    }
}
