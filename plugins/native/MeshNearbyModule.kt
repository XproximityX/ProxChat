package com.xproximity.client

import android.annotation.SuppressLint
import android.bluetooth.*
import android.bluetooth.le.*
import android.content.Context
import android.media.*
import android.os.Build
import android.os.ParcelUuid
import com.facebook.react.bridge.*
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.nio.ByteBuffer
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ConcurrentLinkedQueue
import kotlin.random.Random

@SuppressLint("MissingPermission")
class MeshNearbyModule(private val reactCtx: ReactApplicationContext) : ReactContextBaseJavaModule(reactCtx) {
    override fun getName(): String = "MeshNearbyModule"
    companion object {
        val SERVICE_UUID: UUID = UUID.fromString("7B4A0001-574F-524B-4241-4E4400000001")
        val CHAR_UUID: UUID    = UUID.fromString("7B4A0002-574F-524B-4241-4E4400000002")
        val CCCD_UUID: UUID    = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb")
        const val MAX_TTL: Byte = 5
        private val IDX_TBL = intArrayOf(-1,-1,-1,-1,2,4,6,8,-1,-1,-1,-1,2,4,6,8)
        private val STP_TBL = intArrayOf(7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,
            45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,
            408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,
            2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,
            11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767)
    }
    private var encPred = 0; private var encIdx = 0; private var decPred = 0; private var decIdx = 0
    private fun resetCodec() { encPred=0; encIdx=0; decPred=0; decIdx=0 }
    private fun encodeAdpcm(pcm: ShortArray, count: Int): ByteArray {
        val out = ByteArray(count / 2)
        for (i in 0 until count step 2) {
            val n1 = encSample(pcm[i].toInt())
            val n2 = if (i+1 < count) encSample(pcm[i+1].toInt()) else 0
            out[i/2] = ((n2 shl 4) or (n1 and 0x0F)).toByte()
        }
        return out
    }
    private fun encSample(s: Int): Int {
        var diff = s - encPred; var sign = 0
        if (diff < 0) { sign = 8; diff = -diff }
        val step = STP_TBL[encIdx]; var nib = 0; var rem = diff
        if (rem >= step)       { nib = nib or 4; rem -= step }
        if (rem >= step shr 1) { nib = nib or 2; rem -= step shr 1 }
        if (rem >= step shr 2) { nib = nib or 1 }
        var vp = step shr 3
        if ((nib and 4) != 0) vp += step
        if ((nib and 2) != 0) vp += step shr 1
        if ((nib and 1) != 0) vp += step shr 2
        encPred = (if (sign!=0) encPred - vp else encPred + vp).coerceIn(-32768, 32767)
        encIdx  = (encIdx + IDX_TBL[nib or sign]).coerceIn(0, 88)
        return nib or sign
    }
    private fun decodeAdpcm(adpcm: ByteArray, off: Int, len: Int): ShortArray {
        val out = ShortArray(len * 2)
        for (i in 0 until len) {
            val b = adpcm[off+i].toInt() and 0xFF
            out[i*2]   = decNibble(b and 0x0F).toShort()
            out[i*2+1] = decNibble((b shr 4) and 0x0F).toShort()
        }
        return out
    }
    private fun decNibble(c: Int): Int {
        val step = STP_TBL[decIdx]; var vp = step shr 3
        if ((c and 4)!=0) vp += step
        if ((c and 2)!=0) vp += step shr 1
        if ((c and 1)!=0) vp += step shr 2
        decPred = (if ((c and 8)!=0) decPred - vp else decPred + vp).coerceIn(-32768, 32767)
        decIdx  = (decIdx + IDX_TBL[c]).coerceIn(0, 88)
        return decPred
    }

    @Volatile private var running=false; @Volatile private var micLive=false
    @Volatile private var loopbackActive=false; @Volatile private var endpointName=""
    @Volatile private var activeChannel=""
    private var btManager: BluetoothManager? = null
    private var gattServer: BluetoothGattServer? = null
    private var meshChar: BluetoothGattCharacteristic? = null
    private var advertiser: BluetoothLeAdvertiser? = null
    private var scanner: BluetoothLeScanner? = null
    private val connectedCentrals = ConcurrentHashMap<String, BluetoothDevice>()
    private val connectedGatts    = ConcurrentHashMap<String, BluetoothGatt>()
    private val clientChars       = ConcurrentHashMap<String, BluetoothGattCharacteristic>()
    // FIX-BUG-2/6: cleared on disconnect and on stopMeshNode
    private val connectingAddrs   = ConcurrentHashMap<String, Long>()
    private val peers             = ConcurrentHashMap<String, Triple<String, String, Long>>()
    private val seenIds           = ConcurrentHashMap<Int, Boolean>()
    private val seenQueue         = ConcurrentLinkedQueue<Int>()
    private var audioTrack: AudioTrack? = null

    private fun markSeen(pid: Int): Boolean {
        if (seenIds.putIfAbsent(pid, true) != null) return false
        seenQueue.add(pid)
        while (seenQueue.size > 256) { seenQueue.poll()?.let { seenIds.remove(it) } }
        return true
    }
    private fun emitPeers() {
        try {
            val arr = Arguments.createArray()
            val now = System.currentTimeMillis()
            for ((id, info) in peers) {
                if (now - info.third < 12000L) {
                    val m = Arguments.createMap()
                    m.putString("id", id); m.putString("name", info.first); m.putString("role", info.second)
                    arr.pushMap(m)
                }
            }
            val payload = Arguments.createMap(); payload.putArray("peers", arr)
            reactCtx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit("MeshPeersChanged", payload)
        } catch (_: Exception) {}
    }
    private fun buildPacket(type: Byte, ttl: Byte, pid: Int, isGw: Boolean,
                            sender: String, ch: String, audio: ByteArray): ByteArray {
        val sb = sender.toByteArray(Charsets.UTF_8).take(24).toByteArray()
        val cb = ch.toByteArray(Charsets.UTF_8).take(24).toByteArray()
        return ByteBuffer.allocate(9 + sb.size + cb.size + audio.size)
            .put(type).put(ttl).putInt(pid).put(if (isGw) 1.toByte() else 0.toByte())
            .put(sb.size.toByte()).put(sb).put(cb.size.toByte()).put(cb).put(audio).array()
    }
    // FIX-BUG-5: snapshot pkt to avoid concurrent mutation of char.value
    private fun floodPacket(pkt: ByteArray, excludeAddr: String? = null) {
        val snap = pkt.copyOf()
        val char = meshChar
        if (char != null && gattServer != null) {
            for ((addr, dev) in connectedCentrals) {
                if (addr == excludeAddr) continue
                try {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
                        gattServer?.notifyCharacteristicChanged(dev, char, false, snap)
                    else { @Suppress("DEPRECATION") char.value = snap; @Suppress("DEPRECATION") gattServer?.notifyCharacteristicChanged(dev, char, false) }
                } catch (_: Exception) {}
            }
        }
        for ((addr, gatt) in connectedGatts) {
            if (addr == excludeAddr) continue
            val c = clientChars[addr] ?: continue
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
                    gatt.writeCharacteristic(c, snap, BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE)
                else { @Suppress("DEPRECATION") c.writeType = BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE; @Suppress("DEPRECATION") c.value = snap; @Suppress("DEPRECATION") gatt.writeCharacteristic(c) }
            } catch (_: Exception) {}
        }
    }
    private fun handlePacket(data: ByteArray, srcAddr: String) {
        if (data.size < 9) return
        val buf = ByteBuffer.wrap(data)
        val type = buf.get(); val ttl = buf.get().toInt(); val pid = buf.int; val flags = buf.get().toInt()
        val sLen = buf.get().toInt() and 0xFF
        if (data.size < 9 + sLen) return
        val sb = ByteArray(sLen); buf.get(sb); val sender = String(sb, Charsets.UTF_8)
        val cLen = buf.get().toInt() and 0xFF; val hdr = 9 + sLen + cLen
        if (data.size < hdr) return
        val cb = ByteArray(cLen); buf.get(cb); val ch = String(cb, Charsets.UTF_8)
        if (!markSeen(pid)) return
        if (sender.isNotEmpty() && sender != endpointName) {
            val role = if ((flags and 1)!=0 || sender.startsWith("GW:")) "gateway" else "peer"
            peers[sender] = Triple(sender, role, System.currentTimeMillis()); emitPeers()
        }
        if (type == 0x02.toByte() && sender != endpointName &&
            activeChannel.equals(ch, ignoreCase=true) && data.size > hdr) {
            audioTrack?.write(decodeAdpcm(data, hdr, data.size - hdr), 0, (data.size - hdr) * 2)
        }
        if (ttl > 1) { val rel = data.copyOf(); rel[1] = (ttl-1).toByte(); floodPacket(rel, srcAddr) }
    }

    private val gattServerCb = object : BluetoothGattServerCallback() {
        override fun onConnectionStateChange(d: BluetoothDevice, s: Int, ns: Int) {
            if (ns == BluetoothProfile.STATE_CONNECTED) connectedCentrals[d.address] = d
            else if (ns == BluetoothProfile.STATE_DISCONNECTED) connectedCentrals.remove(d.address)
        }
        override fun onCharacteristicWriteRequest(d: BluetoothDevice, reqId: Int,
            c: BluetoothGattCharacteristic, pw: Boolean, rn: Boolean, off: Int, v: ByteArray?) {
            if (rn) gattServer?.sendResponse(d, reqId, BluetoothGatt.GATT_SUCCESS, 0, null)
            if (v != null) handlePacket(v, d.address)
        }
        override fun onDescriptorWriteRequest(d: BluetoothDevice, reqId: Int,
            desc: BluetoothGattDescriptor, pw: Boolean, rn: Boolean, off: Int, v: ByteArray?) {
            if (rn) gattServer?.sendResponse(d, reqId, BluetoothGatt.GATT_SUCCESS, 0, null)
        }
    }

    private val scanCb = object : ScanCallback() {
        override fun onScanResult(cbType: Int, res: ScanResult) {
            val dev = res.device ?: return; val addr = dev.address ?: return
            if (connectedGatts.containsKey(addr)) return
            val now = System.currentTimeMillis()
            if (now - (connectingAddrs[addr] ?: 0L) < 5000L) return
            connectingAddrs[addr] = now
            dev.connectGatt(reactCtx, false, object : BluetoothGattCallback() {
                override fun onConnectionStateChange(g: BluetoothGatt, s: Int, ns: Int) {
                    if (ns == BluetoothProfile.STATE_CONNECTED) { connectedGatts[addr] = g; g.requestMtu(247) }
                    else if (ns == BluetoothProfile.STATE_DISCONNECTED) {
                        connectedGatts.remove(addr); clientChars.remove(addr)
                        connectingAddrs.remove(addr)   // FIX-BUG-2
                        try { g.close() } catch (_: Exception) {}
                    }
                }
                override fun onMtuChanged(g: BluetoothGatt, mtu: Int, s: Int) { g.discoverServices() }
                override fun onServicesDiscovered(g: BluetoothGatt, s: Int) {
                    val ch = g.getService(SERVICE_UUID)?.getCharacteristic(CHAR_UUID) ?: return
                    clientChars[addr] = ch; g.setCharacteristicNotification(ch, true)
                    val cccd = ch.getDescriptor(CCCD_UUID) ?: return
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
                        g.writeDescriptor(cccd, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE)
                    else { @Suppress("DEPRECATION") cccd.value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE; @Suppress("DEPRECATION") g.writeDescriptor(cccd) }
                }
                override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic, v: ByteArray) { handlePacket(v, addr) }
                @Deprecated("Deprecated in Java")
                override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic) { c.value?.let { handlePacket(it, addr) } }
                override fun onDescriptorWrite(g: BluetoothGatt, d: BluetoothGattDescriptor, s: Int) {
                    val ch = clientChars[addr] ?: return
                    val pid = Random.nextInt(Int.MAX_VALUE) + 1; markSeen(pid)  // FIX-BUG-3
                    val hello = buildPacket(0x01, MAX_TTL, pid, endpointName.startsWith("GW:"), endpointName, activeChannel, ByteArray(0))
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
                        g.writeCharacteristic(ch, hello, BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE)
                    else { @Suppress("DEPRECATION") ch.writeType = BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE; @Suppress("DEPRECATION") ch.value = hello; @Suppress("DEPRECATION") g.writeCharacteristic(ch) }
                }
            }, BluetoothDevice.TRANSPORT_LE)
        }
    }
    private val advCb = object : AdvertiseCallback() {}

    private fun tearDownBle() {
        try { advertiser?.stopAdvertising(advCb) } catch (_: Exception) {}; advertiser = null
        try { scanner?.stopScan(scanCb) } catch (_: Exception) {}; scanner = null
        for ((_, g) in connectedGatts) { try { g.close() } catch (_: Exception) {} }
        connectedGatts.clear(); clientChars.clear(); connectedCentrals.clear()
        connectingAddrs.clear()   // FIX-BUG-6
        try { gattServer?.close() } catch (_: Exception) {}; gattServer = null; meshChar = null
    }

    @ReactMethod
    fun startMeshNode(name: String, advertise: Boolean, discover: Boolean, promise: Promise) {
        // FIX-BUG-1: role flip (GW→P2P or P2P→GW) must restart the BLE stack
        if (running) {
            if (name == endpointName) { promise.resolve(true); return }
            running = false; tearDownBle()
            try { audioTrack?.stop(); audioTrack?.release() } catch (_: Exception) {}; audioTrack = null
        }
        endpointName = name; running = true
        peers.clear(); seenIds.clear(); seenQueue.clear(); resetCodec()
        try {
            btManager = reactCtx.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
            val adapter = btManager?.adapter
            gattServer = btManager?.openGattServer(reactCtx, gattServerCb)
            val svc = BluetoothGattService(SERVICE_UUID, BluetoothGattService.SERVICE_TYPE_PRIMARY)
            // FIX-BUG-4: PROPERTY_READ + PERMISSION_READ required for CCCD subscription
            val ch = BluetoothGattCharacteristic(CHAR_UUID,
                BluetoothGattCharacteristic.PROPERTY_READ or
                BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE or
                BluetoothGattCharacteristic.PROPERTY_NOTIFY,
                BluetoothGattCharacteristic.PERMISSION_READ or
                BluetoothGattCharacteristic.PERMISSION_WRITE)
            ch.addDescriptor(BluetoothGattDescriptor(CCCD_UUID,
                BluetoothGattDescriptor.PERMISSION_WRITE or BluetoothGattDescriptor.PERMISSION_READ))
            svc.addCharacteristic(ch); gattServer?.addService(svc); meshChar = ch
            if (advertise) {
                advertiser = adapter?.bluetoothLeAdvertiser
                advertiser?.startAdvertising(
                    AdvertiseSettings.Builder().setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
                        .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_HIGH).setConnectable(true).build(),
                    AdvertiseData.Builder().setIncludeDeviceName(false).addServiceUuid(ParcelUuid(SERVICE_UUID)).build(), advCb)
            }
            if (discover) {
                scanner = adapter?.bluetoothLeScanner
                scanner?.startScan(listOf(ScanFilter.Builder().setServiceUuid(ParcelUuid(SERVICE_UUID)).build()),
                    ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
                        .setCallbackType(ScanSettings.CALLBACK_TYPE_ALL_MATCHES)
                        .setMatchMode(ScanSettings.MATCH_MODE_AGGRESSIVE).build(), scanCb)
            }
            val sr = 16000
            val minBuf = AudioTrack.getMinBufferSize(sr, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
            audioTrack = AudioTrack.Builder()
                .setAudioAttributes(AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                    .setSampleRate(sr).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                .setBufferSizeInBytes(maxOf(minBuf, 2048)).setTransferMode(AudioTrack.MODE_STREAM).build()
            audioTrack?.play()
            Thread {
                while (running) {
                    val pid = Random.nextInt(Int.MAX_VALUE) + 1; markSeen(pid)  // FIX-BUG-3
                    floodPacket(buildPacket(0x01, MAX_TTL, pid, endpointName.startsWith("GW:"),
                        endpointName, activeChannel, ByteArray(0)))
                    emitPeers(); try { Thread.sleep(2500) } catch (_: Exception) {}
                }
            }.start()
            Thread {
                val recBuf = maxOf(AudioRecord.getMinBufferSize(sr,
                    AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT), 1280)
                var rec: AudioRecord? = null; val pcm = ShortArray(160)
                while (running) {
                    if ((micLive || loopbackActive) && (activeChannel.isNotEmpty() || loopbackActive)) {
                        if (rec == null) {
                            try { rec = AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION,
                                sr, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, recBuf)
                                rec.startRecording() } catch (_: Exception) { rec = null }
                        }
                        val read = try { rec?.read(pcm, 0, pcm.size) ?: -1 } catch (_: Exception) { -1 }
                        if (read > 0) {
                            if (loopbackActive) audioTrack?.write(pcm, 0, read)
                            else {
                                val pid = Random.nextInt(Int.MAX_VALUE) + 1; markSeen(pid)
                                floodPacket(buildPacket(0x02, MAX_TTL, pid, endpointName.startsWith("GW:"),
                                    endpointName, activeChannel, encodeAdpcm(pcm, read)))
                            }
                        }
                    } else {
                        if (rec != null) { try { rec.stop(); rec.release() } catch (_: Exception) {}; rec = null }
                        try { Thread.sleep(80) } catch (_: Exception) {}
                    }
                }
                try { rec?.stop(); rec?.release() } catch (_: Exception) {}
            }.start()
            promise.resolve(true)
        } catch (e: Exception) { running = false; promise.reject("BLE_ERR", e.message) }
    }

    @ReactMethod fun setActiveMeshChannel(ch: String, tx: Boolean, p: Promise) { activeChannel = ch; micLive = tx; p.resolve(true) }
    @ReactMethod fun startLoopbackTest(en: Boolean, p: Promise) { loopbackActive = en; p.resolve(true) }
    @ReactMethod fun stopMeshNode(p: Promise) {
        running = false; micLive = false; loopbackActive = false; tearDownBle()
        try { audioTrack?.stop(); audioTrack?.release() } catch (_: Exception) {}; audioTrack = null
        peers.clear(); emitPeers(); p.resolve(true)
    }
}
