package com.xproximity.client

import android.annotation.SuppressLint
import android.bluetooth.*
import android.bluetooth.le.*
import android.content.Context
import android.media.*
import android.os.*
import com.facebook.react.bridge.*
import java.util.UUID
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.sin
import kotlin.random.Random

/**
 * BLE GATT voice mesh — Android counterpart of MeshNearbyModule.swift.
 *
 * Wire format (byte-identical to iOS):
 *   [0] type 0x01 hello / 0x02 voice   [1] ttl   [2..5] pid UInt32 BE
 *   [6] flags (bit0 = gateway)         [7] gwHops
 *   [8] sLen + sender UTF-8 (<=24)     [.] cLen + channel UTF-8 (<=24)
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
        const val RX_QUEUE_MAX   = 5            // same jitter cap as iOS rxQueue
        const val REQ_MTU        = 247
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
    private fun resetCodec() { encPred = 0; encIdx = 0 }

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

    // ───────────────────────────── 16 kHz -> 8 kHz anti-alias decimator ─────────────────────────────
    /** 31-tap Hamming-windowed sinc low-pass (fc = 3.5 kHz @ 16 kHz), decimate by 2. Streaming-safe. */
    private class Decimator2 {
        private val n = 31
        private val taps = FloatArray(n)
        private val hist = FloatArray(n - 1)
        private var phase = 0
        init {
            val fc = 3500.0 / CAPTURE_RATE; val m = (n - 1) / 2.0; var sum = 0.0
            for (k in 0 until n) {
                val x = k - m
                val sinc = if (x == 0.0) 2 * fc else sin(2 * PI * fc * x) / (PI * x)
                val w = 0.54 - 0.46 * cos(2 * PI * k / (n - 1))
                taps[k] = (sinc * w).toFloat(); sum += taps[k]
            }
            for (k in 0 until n) taps[k] = (taps[k] / sum).toFloat()
        }
        fun reset() { hist.fill(0f); phase = 0 }
        /** Writes decimated samples to [out]; returns count. [out] must hold >= count/2 + 1. */
        fun process(input: ShortArray, count: Int, out: ShortArray): Int {
            val h = hist.size; val buf = FloatArray(h + count)
            System.arraycopy(hist, 0, buf, 0, h)
            for (i in 0 until count) buf[h + i] = input[i].toFloat()
            var j = h + phase; var o = 0
            while (j < buf.size) {
                var acc = 0f
                for (k in 0 until n) acc += taps[k] * buf[j - k]
                out[o++] = acc.toInt().coerceIn(-32768, 32767).toShort()
                j += 2
            }
            phase = j - buf.size
            System.arraycopy(buf, buf.size - h, hist, 0, h)
            return o
        }
    }

    // ───────────────────────────── State ─────────────────────────────
    data class PeerInfo(
        val name: String, val role: String, var gwHops: Int, var reportedParent: String,
        var rssi: Int, var bleAddr: String?, var lastSeen: Long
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
    @Volatile private var generation = 0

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

    // Playback jitter queue (shared between bleHandler and playback thread).
    private val rxLock = ReentrantLock()
    private val rxCond = rxLock.newCondition()
    private val rxQueue = ArrayDeque<ShortArray>()

    private var micThread: Thread? = null
    private var playThread: Thread? = null

    // ───────────────────────────── JS events ─────────────────────────────
    private fun emit(name: String, payload: WritableMap) {
        try { if (reactCtx.hasActiveReactInstance()) reactCtx.emitDeviceEvent(name, payload) } catch (_: Exception) {}
    }
    private fun emitLog(level: String, tag: String, msg: String) {
        val m = Arguments.createMap(); m.putString("level", level); m.putString("tag", tag); m.putString("msg", msg)
        emit("MeshDebugLog", m)
    }
    private fun emitStat(dir: String) {
        val m = Arguments.createMap(); m.putString("dir", dir); emit("MeshPacketStat", m)
    }
    private fun emitPeers() {
        recomputeRoute()
        val arr = Arguments.createArray(); val now = System.currentTimeMillis()
        for ((id, info) in peers) {
            if (now - info.lastSeen < PEER_TTL_MS) {
                val m = Arguments.createMap()
                m.putString("id", id); m.putString("name", info.name); m.putString("role", info.role)
                m.putInt("gwHops", info.gwHops); m.putString("transport", "ble")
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

    private fun buildPacket(type: Byte, ttl: Byte, pid: Int, isGw: Boolean,
                            sender: String, ch: String, body: ByteArray): ByteArray {
        recomputeRoute()
        val sb = utf8Prefix(sender, 24); val cb = utf8Prefix(ch, 24)
        val out = ByteArray(10 + sb.size + cb.size + body.size); var o = 0
        out[o++] = type; out[o++] = ttl
        out[o++] = (pid ushr 24).toByte(); out[o++] = (pid ushr 16).toByte()
        out[o++] = (pid ushr 8).toByte();  out[o++] = pid.toByte()
        out[o++] = (if (isGw) 1 else 0).toByte(); out[o++] = myGwHops.coerceIn(0, 255).toByte()
        out[o++] = sb.size.toByte(); System.arraycopy(sb, 0, out, o, sb.size); o += sb.size
        out[o++] = cb.size.toByte(); System.arraycopy(cb, 0, out, o, cb.size); o += cb.size
        System.arraycopy(body, 0, out, o, body.size)
        return out
    }

    private fun floodPacket(pkt: ByteArray, excludeAddr: String? = null) {
        val isUpstreamVoice = pkt[0] == 0x02.toByte() && !endpointName.startsWith("GW:") && myBestParent.isNotEmpty()
        if (isUpstreamVoice) {
            val p = peers[myBestParent] ?: return
            if (System.currentTimeMillis() - p.lastSeen >= PEER_TTL_MS) return
            val a = p.bleAddr ?: return
            if (a != excludeAddr) sendToAddr(a, pkt)
            return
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

    private fun handlePacket(data: ByteArray, srcAddr: String) {
        if (!running || data.size < 10) return
        val type = data[0]; val ttl = data[1].toInt() and 0xFF
        val pid = ((data[2].toInt() and 0xFF) shl 24) or ((data[3].toInt() and 0xFF) shl 16) or
                  ((data[4].toInt() and 0xFF) shl 8) or (data[5].toInt() and 0xFF)
        val flags = data[6].toInt() and 0xFF; val gwHops = data[7].toInt() and 0xFF
        val sLen = data[8].toInt() and 0xFF
        if (data.size < 10 + sLen) return
        val sender = String(data, 9, sLen, Charsets.UTF_8)
        val cLen = data[9 + sLen].toInt() and 0xFF; val hdr = 10 + sLen + cLen
        if (data.size < hdr) return
        val ch = String(data, 10 + sLen, cLen, Charsets.UTF_8)
        if (!markSeen(pid)) return

        if (sender.isNotEmpty() && sender != endpointName) {
            val role = if ((flags and 1) != 0 || sender.startsWith("GW:")) "gateway" else "peer"
            val repParent = if (type == 0x01.toByte() && data.size > hdr) String(data, hdr, data.size - hdr, Charsets.UTF_8) else ""
            val existing = peers[sender]
            val bid = srcAddr
            val rssi = addrRssi[bid] ?: existing?.rssi ?: -65
            peers[sender] = PeerInfo(sender, role, gwHops,
                if (type == 0x01.toByte()) repParent else (existing?.reportedParent ?: ""),
                rssi, bid, System.currentTimeMillis())
            emitPeers()
        }
        if (type == 0x02.toByte() && sender != endpointName &&
            ch.equals(activeChannel, ignoreCase = true) && data.size > hdr) {
            emitStat("rx")
            enqueuePlayback(decodeFramedAdpcm(data, hdr, data.size - hdr))
        }
        if (type == 0x03.toByte() && sender != endpointName && data.size > hdr) {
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
        floodPacket(buildPacket(0x02, MAX_TTL, pid, endpointName.startsWith("GW:"), endpointName, activeChannel, adpcm))
    }

    // ───────────────────────────── Per-link write queue (bleHandler) ─────────────────────────────
    private fun enqueue(link: Link, pkt: ByteArray) {
        val isVoice = pkt[0] == 0x02.toByte()
        val now = SystemClock.uptimeMillis()
        if (!isVoice) {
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
                serverLinks.remove(addr); subscribedAddrs.remove(addr); ctrlUntil.remove("S:$addr")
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
                l.ready = enable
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
        ctrlUntil.remove(link.key); link.q.clear()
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
            if (status == BluetoothGatt.GATT_SUCCESS) { link.ready = true; sendHelloNow() } else dropClient(link)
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
    private fun enqueuePlayback(samples: ShortArray) {
        if (samples.isEmpty()) return
        rxLock.withLock {
            while (rxQueue.size >= RX_QUEUE_MAX) rxQueue.removeFirst()
            rxQueue.addLast(samples)
            rxCond.signal()
        }
    }

    private fun startAudioThreads(gen: Int) {
        playThread = Thread({ playbackLoop(gen) }, "mesh-play").apply { priority = Thread.MAX_PRIORITY; start() }
        micThread = Thread({ captureLoop(gen) }, "mesh-mic").apply { priority = Thread.MAX_PRIORITY; start() }
    }

    private fun stopAudioThreads() {
        rxLock.withLock { rxQueue.clear(); rxCond.signalAll() }
        for (t in listOf(micThread, playThread)) { try { t?.join(400) } catch (_: Exception) {} }
        micThread = null; playThread = null
    }

    private fun alive(gen: Int) = running && gen == generation

    private fun playbackLoop(gen: Int) {
        Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
        var track: AudioTrack? = null
        try {
            val minBuf = AudioTrack.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
            val t = AudioTrack.Builder()
                .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setSampleRate(SAMPLE_RATE).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                .setBufferSizeInBytes(maxOf(minBuf * 2, 3200)).setTransferMode(AudioTrack.MODE_STREAM).build()
            track = t
            // Loudspeaker routing (iOS: overrideOutputAudioPort(.speaker)).
            try {
                val am = reactCtx.getSystemService(Context.AUDIO_SERVICE) as AudioManager
                am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
                    .firstOrNull { it.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER }?.let { t.setPreferredDevice(it) }
            } catch (_: Exception) {}
            t.play()
            val silence = ShortArray(320)                   // 40 ms primer (iOS FIX 5)
            t.write(silence, 0, silence.size)
            emitLog("BLE", "Audio", "playback ready 8kHz minBuf=$minBuf")
            var idle = true; var lastFrame = 0L
            while (alive(gen)) {
                val frame: ShortArray? = rxLock.withLock {
                    if (rxQueue.isEmpty()) rxCond.await(30, java.util.concurrent.TimeUnit.MILLISECONDS)
                    rxQueue.removeFirstOrNull()
                }
                val now = SystemClock.uptimeMillis()
                if (frame == null) { if (!idle && now - lastFrame > 200) idle = true; continue }
                if (idle) {
                    // New talk-spurt: re-prime so BLE jitter doesn't starve the first frames (no click).
                    t.write(silence, 0, silence.size); idle = false
                }
                t.write(frame, 0, frame.size)
                lastFrame = now
            }
        } catch (e: Exception) {
            emitLog("ERR", "Audio", "playback err: ${e.message}")
        } finally {
            try { track?.pause(); track?.flush(); track?.stop() } catch (_: Exception) {}
            try { track?.release() } catch (_: Exception) {}
        }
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

    private fun captureLoop(gen: Int) {
        Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
        var rec: AudioRecord? = null; var recRate = CAPTURE_RATE
        val dec = Decimator2()
        val inBuf = ShortArray(320)                         // 20 ms @ 16 kHz
        val decBuf = ShortArray(inBuf.size / 2 + 2)
        val frame = ShortArray(FRAME_SAMPLES); var fill = 0
        var lastFailLog = 0L
        fun closeRec() { try { rec?.stop() } catch (_: Exception) {}; try { rec?.release() } catch (_: Exception) {}; rec = null }
        try {
            while (alive(gen)) {
                val shouldCapture = loopbackActive || (micLive && activeChannel.isNotEmpty())
                if (!shouldCapture) {
                    if (rec != null) { closeRec(); fill = 0 }
                    try { Thread.sleep(40) } catch (_: InterruptedException) { break }
                    continue
                }
                if (rec == null) {
                    recRate = CAPTURE_RATE
                    rec = openRecorder(CAPTURE_RATE) ?: openRecorder(SAMPLE_RATE).also { recRate = SAMPLE_RATE }
                    if (rec == null) {
                        val now = SystemClock.uptimeMillis()
                        if (now - lastFailLog > 5000) { lastFailLog = now; emitLog("ERR", "Audio", "AudioRecord unavailable (RECORD_AUDIO?)") }
                        try { Thread.sleep(500) } catch (_: InterruptedException) { break }
                        continue
                    }
                    resetCodec(); dec.reset(); fill = 0
                    emitLog("BLE", "Audio", "mic open ${recRate}Hz")
                }
                val want = if (recRate == CAPTURE_RATE) inBuf.size else FRAME_SAMPLES
                val read = try { rec!!.read(inBuf, 0, want) } catch (_: Exception) { -1 }
                if (read <= 0) { closeRec(); continue }
                val outN: Int; val src: ShortArray
                if (recRate == CAPTURE_RATE) { outN = dec.process(inBuf, read, decBuf); src = decBuf }
                else { outN = read; src = inBuf }
                var i = 0
                while (i < outN) {
                    val n = minOf(FRAME_SAMPLES - fill, outN - i)
                    System.arraycopy(src, i, frame, fill, n); fill += n; i += n
                    if (fill == FRAME_SAMPLES) {
                        fill = 0
                        if (loopbackActive) enqueuePlayback(frame.copyOf())
                        else if (micLive && activeChannel.isNotEmpty()) {
                            var sum = 0.0
                            for (s in 0 until FRAME_SAMPLES) { val f = frame[s].toDouble() / 32768.0; sum += f * f }
                            val rms = kotlin.math.sqrt(sum / FRAME_SAMPLES).toFloat()
                            if (rms > 0.012f) {
                                val lm = Arguments.createMap(); lm.putDouble("rms", rms.toDouble())
                                emit("MeshAudioLevel", lm)
                            }
                            val adpcm = encodeFramedAdpcm(frame, FRAME_SAMPLES)
                            bleHandler.post { sendVoiceFrame(adpcm) }
                        }
                    }
                }
            }
        } finally { closeRec() }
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
            val sb = ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
                .setCallbackType(ScanSettings.CALLBACK_TYPE_ALL_MATCHES).setReportDelay(0)
            if (Build.VERSION.SDK_INT >= 26 && codedPhy) {
                // Non-legacy scan reports both legacy 1M and extended (Coded) advertisements.
                sb.setLegacy(false).setPhy(ScanSettings.PHY_LE_ALL_SUPPORTED)
            }
            val settings = sb.build()
            scanner?.startScan(listOf(ScanFilter.Builder().setServiceUuid(ParcelUuid(SERVICE_UUID)).build()), settings, scanCb)
        }

        val tick = object : Runnable {
            override fun run() {
                if (!running) return
                sendHelloNow(); emitPeers()
                val now = SystemClock.uptimeMillis()
                for (l in clientLinks.values.toList() + serverLinks.values.toList())
                    if (l.busy && now - l.busySince > LINK_BUSY_TIMEOUT_MS) { l.busy = false; pump(l) }
                bleHandler.postAtTime(this, session, SystemClock.uptimeMillis() + HELLO_MS)
            }
        }
        bleHandler.postAtTime(tick, session, SystemClock.uptimeMillis() + HELLO_MS)
    }

    private fun tearDownBle() {
        bleHandler.removeCallbacksAndMessages(session)
        session = Any()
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
        ctrlUntil.clear(); addrRssi.clear()
    }

    private fun stopInternal() {
        running = false; generation++
        tearDownBle()
        stopAudioThreads()
        peers.clear(); seenIds.clear(); seenOrder.clear()
    }

    // ───────────────────────────── React methods ─────────────────────────────
    @ReactMethod
    fun startMeshNode(name: String, advertise: Boolean, discover: Boolean, promise: Promise) {
        bleHandler.post {
            if (running && name == endpointName) { promise.resolve(true); return@post }
            if (running) stopInternal()
            endpointName = name
            peers.clear(); seenIds.clear(); seenOrder.clear(); myBestParent = ""; myGwHops = 255
            rxLock.withLock { rxQueue.clear() }
            running = true
            val gen = ++generation
            try {
                setupBle(name, advertise, discover)
                startAudioThreads(gen)
                promise.resolve(true)
            } catch (e: Exception) {
                emitLog("ERR", "Node", "start failed: ${e.message}")
                stopInternal()
                promise.reject("BLE_ERR", e.message ?: e.toString(), e)
            }
        }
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

    @ReactMethod
    fun startLoopbackTest(enabled: Boolean, p: Promise) {
        loopbackActive = enabled
        if (!enabled) rxLock.withLock { rxQueue.clear() }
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
            micLive = false; loopbackActive = false
            stopInternal()
            emitPeers()
            p.resolve(true)
        }
    }

    override fun invalidate() {
        bleHandler.post { stopInternal() }
        bleThread.quitSafely()
        super.invalidate()
    }
}
