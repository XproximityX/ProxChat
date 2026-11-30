package com.xproximity.client

import android.annotation.SuppressLint
import android.bluetooth.*
import android.bluetooth.le.*
import android.content.Context
import android.media.*
import android.net.*
import android.net.wifi.*
import android.net.wifi.p2p.*
import android.os.*
import com.facebook.react.bridge.*
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.net.*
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
        const val UDP_PORT      = 45123
        const val SAMPLE_RATE   = 8000
        const val FRAME_SAMPLES = 320
        const val MAX_TTL: Byte = 5
        private val IDX_TBL = intArrayOf(-1,-1,-1,-1,2,4,6,8,-1,-1,-1,-1,2,4,6,8)
        private val STP_TBL = intArrayOf(7,8,9,10,11,12,13,14,16,17,19,21,23,25,28,31,34,37,41,
            45,50,55,60,66,73,80,88,97,107,118,130,143,157,173,190,209,230,253,279,307,337,371,
            408,449,494,544,598,658,724,796,876,963,1060,1166,1282,1411,1552,1707,1878,2066,2272,
            2499,2749,3024,3327,3660,4026,4428,4871,5358,5894,6484,7132,7845,8630,9493,10442,
            11487,12635,13899,15289,16818,18500,20350,22385,24623,27086,29794,32767)
    }

    data class PeerInfo(
        val name: String, val role: String, var gwHops: Int, var reportedParent: String,
        var rssi: Int, var udpAddr: InetAddress?, var udpPort: Int, var bleAddr: String?, var lastSeen: Long
    )

    private var encPred = 0; private var encIdx = 0
    private fun resetCodec() { encPred = 0; encIdx = 0 }

    private fun encodeFramedAdpcm(pcm: ShortArray, count: Int): ByteArray {
        val hdrPred = encPred; val hdrIdx = encIdx
        val out = ByteArray(3 + (count / 2))
        out.set(0, ((hdrPred shr 8) and 0xFF).toByte())
        out.set(1, (hdrPred and 0xFF).toByte())
        out.set(2, hdrIdx.toByte())
        for (i in 0 until count step 2) {
            val n1 = encSample(pcm.get(i).toInt())
            val n2 = if (i + 1 < count) encSample(pcm.get(i + 1).toInt()) else 0
            out.set(3 + (i / 2), ((n2 shl 4) or (n1 and 0x0F)).toByte())
        }
        return out
    }

    private fun encSample(s: Int): Int {
        var diff = s - encPred; var sign = 0
        if (diff < 0) { sign = 8; diff = -diff }
        val step = STP_TBL.get(encIdx); var nib = 0; var rem = diff
        if (rem >= step)       { nib = nib or 4; rem -= step }
        if (rem >= step shr 1) { nib = nib or 2; rem -= step shr 1 }
        if (rem >= step shr 2) { nib = nib or 1 }
        var vp = step shr 3
        if ((nib and 4) != 0) vp += step
        if ((nib and 2) != 0) vp += step shr 1
        if ((nib and 1) != 0) vp += step shr 2
        encPred = (if (sign != 0) encPred - vp else encPred + vp).coerceIn(-32768, 32767)
        encIdx  = (encIdx + IDX_TBL.get(nib or sign)).coerceIn(0, 88)
        return nib or sign
    }

    private fun decodeFramedAdpcm(data: ByteArray, off: Int, len: Int): ShortArray {
        if (len <= 3) return ShortArray(0)
        var pred = ((data.get(off).toInt() and 0xFF) shl 8) or (data.get(off + 1).toInt() and 0xFF)
        if (pred >= 32768) pred -= 65536
        var idx = (data.get(off + 2).toInt() and 0xFF).coerceIn(0, 88)
        val bodyLen = len - 3
        val out = ShortArray(bodyLen * 2)
        for (i in 0 until bodyLen) {
            val b = data.get(off + 3 + i).toInt() and 0xFF
            for (n in 0..1) {
                val c = if (n == 0) (b and 0x0F) else ((b shr 4) and 0x0F)
                val step = STP_TBL.get(idx); var vp = step shr 3
                if ((c and 4) != 0) vp += step
                if ((c and 2) != 0) vp += step shr 1
                if ((c and 1) != 0) vp += step shr 2
                pred = (if ((c and 8) != 0) pred - vp else pred + vp).coerceIn(-32768, 32767)
                idx = (idx + IDX_TBL.get(c)).coerceIn(0, 88)
                out.set(i * 2 + n, pred.toShort())
            }
        }
        return out
    }

    @Volatile private var running = false; @Volatile private var micLive = false
    @Volatile private var loopbackActive = false; @Volatile private var endpointName = ""
    @Volatile private var activeChannel = ""
    @Volatile private var myGwHops = 255; @Volatile private var myBestParent = ""

    // Autonomous Wi-Fi Direct Group & Client state
    private var p2pManager: WifiP2pManager? = null
    private var p2pChannel: WifiP2pManager.Channel? = null
    @Volatile private var p2pGroupSsid = ""
    @Volatile private var p2pGroupPass = ""
    @Volatile private var p2pGroupActive = false
    @Volatile private var p2pCreating = false
    @Volatile private var joinedPeerSsid = ""
    private var p2pNetCallback: ConnectivityManager.NetworkCallback? = null
    @Volatile private var boundP2pNetwork: Network? = null

    private var btManager: BluetoothManager? = null
    private var gattServer: BluetoothGattServer? = null
    private var meshChar: BluetoothGattCharacteristic? = null
    private var advertiser: BluetoothLeAdvertiser? = null
    private var scanner: BluetoothLeScanner? = null
    private var udpSocket: DatagramSocket? = null
    private val connectedCentrals = ConcurrentHashMap<String, BluetoothDevice>()
    private val connectedGatts    = ConcurrentHashMap<String, BluetoothGatt>()
    private val clientChars       = ConcurrentHashMap<String, BluetoothGattCharacteristic>()
    private val connectingAddrs   = ConcurrentHashMap<String, Long>()
    private val bleBusyUntil      = ConcurrentHashMap<String, Long>()
    private val addrRssi          = ConcurrentHashMap<String, Int>()
    private val peers             = ConcurrentHashMap<String, PeerInfo>()
    private val seenIds           = ConcurrentHashMap<Int, Boolean>()
    private val seenQueue         = ConcurrentLinkedQueue<Int>()
    private var audioTrack: AudioTrack? = null
    private fun getLocalLanIpv4(): ByteArray {
        try {
            val ifaces = NetworkInterface.getNetworkInterfaces() ?: return ByteArray(4)
            var fallback = ByteArray(4)
            for (ni in ifaces) {
                if (!ni.isUp || ni.isLoopback) continue
                val n = ni.name.lowercase()
                val isP2p = n.startsWith("p2p")
                val isLan = n.startsWith("wlan") || n.startsWith("ap") || n.startsWith("swlan") || n.startsWith("eth")
                if (!isP2p && !isLan) continue
                for (addr in ni.inetAddresses) {
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        if (isP2p) return addr.address
                        fallback = addr.address
                    }
                }
            }
            return fallback
        } catch (_: Exception) {}
        return ByteArray(4)
    }

    private fun ensureAutonomousWifiDirectGroup() {
        if (!running || p2pGroupActive || p2pCreating || joinedPeerSsid.isNotEmpty()) return
        val now = System.currentTimeMillis()
        val activePeers = peers.values.filter { now - it.lastSeen < 12000L }
        if (activePeers.isEmpty()) return
        if (activePeers.any { it.udpAddr != null }) return

        // Deterministic election: Gateway wins, else lexicographically smallest endpointName creates the Wi-Fi Direct group
        val iAmLeader = endpointName.startsWith("GW:") ||
            (!activePeers.any { it.name.startsWith("GW:") } && activePeers.all { endpointName < it.name })
        if (!iAmLeader) return

        val mgr = p2pManager ?: return; val ch = p2pChannel ?: return
        p2pCreating = true
        try {
            mgr.createGroup(ch, object : WifiP2pManager.ActionListener {
                override fun onSuccess() {
                    Handler(Looper.getMainLooper()).postDelayed({
                        mgr.requestGroupInfo(ch) { group ->
                            p2pCreating = false
                            if (group != null && !group.networkName.isNullOrEmpty() && !group.passphrase.isNullOrEmpty()) {
                                p2pGroupSsid = group.networkName
                                p2pGroupPass = group.passphrase
                                p2pGroupActive = true
                            }
                        }
                    }, 600L)
                }
                override fun onFailure(reason: Int) { p2pCreating = false }
            })
        } catch (_: Exception) { p2pCreating = false }
    }

    private fun joinPeerWifiDirectGroup(ssid: String, pass: String) {
        if (!running || p2pGroupActive || ssid.isEmpty() || pass.isEmpty() || joinedPeerSsid == ssid) return
        joinedPeerSsid = ssid
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val spec = WifiNetworkSpecifier.Builder()
                    .setSsid(ssid)
                    .setWpa2Passphrase(pass)
                    .build()
                val req = NetworkRequest.Builder()
                    .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
                    .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    .setNetworkSpecifier(spec)
                    .build()
                val cm = reactCtx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
                p2pNetCallback?.let { try { cm.unregisterNetworkCallback(it) } catch (_: Exception) {} }
                val cb = object : ConnectivityManager.NetworkCallback() {
                    override fun onAvailable(network: Network) {
                        boundP2pNetwork = network
                        try { udpSocket?.let { network.bindSocket(it) } } catch (_: Exception) {}
                    }
                    override fun onLost(network: Network) {
                        if (boundP2pNetwork == network) boundP2pNetwork = null
                        joinedPeerSsid = ""
                    }
                    override fun onUnavailable() { joinedPeerSsid = "" }
                }
                p2pNetCallback = cb
                cm.requestNetwork(req, cb)
            } else {
                @Suppress("DEPRECATION")
                val wm = reactCtx.applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager ?: return
                @Suppress("DEPRECATION")
                val cfg = WifiConfiguration().apply {
                    SSID = "\"$ssid\""
                    preSharedKey = "\"$pass\""
                }
                @Suppress("DEPRECATION")
                val netId = wm.addNetwork(cfg)
                if (netId != -1) {
                    @Suppress("DEPRECATION")
                    wm.enableNetwork(netId, true)
                }
            }
        } catch (_: Exception) { joinedPeerSsid = "" }
    }

    private fun recomputeRoute() {
        if (endpointName.startsWith("GW:")) { myGwHops = 0; myBestParent = endpointName; return }
        val now = System.currentTimeMillis()
        var bestHop = 255; var bestScore = Int.MIN_VALUE; var chosen = ""
        for ((name, p) in peers) {
            if (now - p.lastSeen > 12000L || p.reportedParent == endpointName || p.gwHops >= 254) continue
            val candHop = p.gwHops + 1
            val score = (if (p.udpAddr != null) 1000 else 0) + p.rssi + (if (name == myBestParent) 15 else 0)
            if (candHop < bestHop || (candHop == bestHop && score > bestScore)) {
                bestHop = candHop; bestScore = score; chosen = name
            }
        }
        myGwHops = bestHop; myBestParent = chosen
    }

    private fun markSeen(pid: Int): Boolean {
        if (seenIds.putIfAbsent(pid, true) != null) return false
        seenQueue.add(pid)
        while (seenQueue.size > 256) { seenQueue.poll()?.let { seenIds.remove(it) } }
        return true
    }

    private fun emitPeers() {
        try {
            recomputeRoute()
            ensureAutonomousWifiDirectGroup()
            val arr = Arguments.createArray()
            val now = System.currentTimeMillis()
            for ((id, info) in peers) {
                if (now - info.lastSeen < 12000L) {
                    val m = Arguments.createMap()
                    m.putString("id", id); m.putString("name", info.name); m.putString("role", info.role)
                    m.putInt("gwHops", info.gwHops)
                    m.putString("transport", if (info.udpAddr != null) "udp" else "ble")
                    arr.pushMap(m)
                }
            }
            val payload = Arguments.createMap(); payload.putArray("peers", arr)
            reactCtx.getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit("MeshPeersChanged", payload)
        } catch (_: Exception) {}
    }

    private fun buildHelloPayload(): ByteArray {
        val ip = getLocalLanIpv4()
        val meta = if (p2pGroupActive && p2pGroupSsid.isNotEmpty() && p2pGroupPass.isNotEmpty())
            "${myBestParent.take(24)}\nWIFI:$p2pGroupSsid\t$p2pGroupPass"
        else myBestParent.take(24)
        val pb = meta.toByteArray(Charsets.UTF_8)
        return ByteBuffer.allocate(6 + pb.size).put(ip).putShort(UDP_PORT.toShort()).put(pb).array()
    }

    private fun buildPacket(type: Byte, ttl: Byte, pid: Int, isGw: Boolean,
                            sender: String, ch: String, body: ByteArray): ByteArray {
        recomputeRoute()
        val sb = sender.toByteArray(Charsets.UTF_8).take(24).toByteArray()
        val cb = ch.toByteArray(Charsets.UTF_8).take(24).toByteArray()
        val ip = getLocalLanIpv4()
        val flags = ((if (isGw) 1 else 0) or (if (ip.any { it != 0.toByte() }) 2 else 0)).toByte()
        return ByteBuffer.allocate(10 + sb.size + cb.size + body.size)
            .put(type).put(ttl).putInt(pid).put(flags).put(myGwHops.coerceIn(0, 255).toByte())
            .put(sb.size.toByte()).put(sb).put(cb.size.toByte()).put(cb).put(body).array()
    }
    private fun sendBleToAddr(addr: String, snap: ByteArray) {
        val now = System.currentTimeMillis()
        val isVoice = (snap.get(0) == 0x02.toByte())
        if (isVoice && now < (bleBusyUntil.get(addr) ?: 0L)) return
        bleBusyUntil.put(addr, now + 55L)

        val char = meshChar; val dev = connectedCentrals.get(addr)
        if (char != null && gattServer != null && dev != null) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
                    gattServer?.notifyCharacteristicChanged(dev, char, false, snap)
                else { @Suppress("DEPRECATION") char.value = snap; @Suppress("DEPRECATION") gattServer?.notifyCharacteristicChanged(dev, char, false) }
            } catch (_: Exception) {}
        }
        val gatt = connectedGatts.get(addr); val cChar = clientChars.get(addr)
        if (gatt != null && cChar != null) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
                    gatt.writeCharacteristic(cChar, snap, BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE)
                else { @Suppress("DEPRECATION") cChar.writeType = BluetoothGattCharacteristic.WRITE_TYPE_NO_RESPONSE; @Suppress("DEPRECATION") cChar.value = snap; @Suppress("DEPRECATION") gatt.writeCharacteristic(cChar) }
            } catch (_: Exception) {}
        }
    }

    private fun floodPacket(pkt: ByteArray, excludeAddr: String? = null) {
        val snap = pkt.copyOf(); val now = System.currentTimeMillis()
        val sentBleAddrs = HashSet<String>()
        val isUpstreamVoice = (snap.get(0) == 0x02.toByte()) && !endpointName.startsWith("GW:") && myBestParent.isNotEmpty()
        for ((name, p) in peers) {
            if (now - p.lastSeen > 12000L) continue
            if (p.bleAddr != null && p.bleAddr == excludeAddr) continue
            if (isUpstreamVoice && name != myBestParent) continue
            val uAddr = p.udpAddr; val sock = udpSocket
            if (uAddr != null && sock != null && !sock.isClosed && p.udpPort > 0) {
                try { sock.send(DatagramPacket(snap, snap.size, uAddr, p.udpPort)); continue } catch (_: Exception) {}
            }
            p.bleAddr?.let { addr -> sendBleToAddr(addr, snap); sentBleAddrs.add(addr) }
        }
        if (!isUpstreamVoice) {
            for (addr in connectedCentrals.keys) if (addr != excludeAddr && !sentBleAddrs.contains(addr)) sendBleToAddr(addr, snap)
            for (addr in connectedGatts.keys) if (addr != excludeAddr && !sentBleAddrs.contains(addr)) sendBleToAddr(addr, snap)
        }
    }

    private fun handlePacket(data: ByteArray, srcAddr: String) {
        if (data.size < 10) return
        val buf = ByteBuffer.wrap(data)
        val type = buf.get(); val ttl = buf.get().toInt(); val pid = buf.int
        val flags = buf.get().toInt(); val gwHops = buf.get().toInt() and 0xFF
        val sLen = buf.get().toInt() and 0xFF
        if (data.size < 10 + sLen) return
        val sb = ByteArray(sLen); buf.get(sb); val sender = String(sb, Charsets.UTF_8)
        val cLen = buf.get().toInt() and 0xFF; val hdr = 10 + sLen + cLen
        if (data.size < hdr) return
        val cb = ByteArray(cLen); buf.get(cb); val ch = String(cb, Charsets.UTF_8)
        if (!markSeen(pid)) return

        if (sender.isNotEmpty() && sender != endpointName) {
            val role = if ((flags and 1) != 0 || sender.startsWith("GW:")) "gateway" else "peer"
            var peerIp: InetAddress? = null; var peerPort = 0; var repParent = ""
            if (type == 0x01.toByte() && data.size >= hdr + 6) {
                val ipBytes = ByteArray(4); buf.get(ipBytes)
                peerPort = buf.short.toInt() and 0xFFFF
                if (ipBytes.any { it != 0.toByte() }) {
                    try { peerIp = InetAddress.getByAddress(ipBytes) } catch (_: Exception) {}
                }
                if (data.size > hdr + 6) {
                    val pb = ByteArray(data.size - hdr - 6); buf.get(pb)
                    val meta = String(pb, Charsets.UTF_8)
                    val lines = meta.split("\n")
                    repParent = lines.firstOrNull() ?: ""
                    val wifiLine = lines.firstOrNull { it.startsWith("WIFI:") }
                    if (wifiLine != null) {
                        val parts = wifiLine.removePrefix("WIFI:").split("\t")
                        if (parts.size == 2) joinPeerWifiDirectGroup(parts.get(0), parts.get(1))
                    }
                }
            }
            val existing = peers.get(sender)
            val bleA = if (srcAddr.contains(":")) srcAddr else existing?.bleAddr
            val rssi = if (bleA != null) (addrRssi.get(bleA) ?: existing?.rssi ?: -70) else (existing?.rssi ?: -60)
            peers.put(sender, PeerInfo(
                name = sender, role = role, gwHops = gwHops,
                reportedParent = if (type == 0x01.toByte()) repParent else (existing?.reportedParent ?: ""),
                rssi = rssi,
                udpAddr = if (type == 0x01.toByte()) peerIp else existing?.udpAddr,
                udpPort = if (type == 0x01.toByte()) peerPort else (existing?.udpPort ?: 0),
                bleAddr = bleA, lastSeen = System.currentTimeMillis()
            ))
            emitPeers()
        }
        if (type == 0x02.toByte() && sender != endpointName &&
            activeChannel.equals(ch, ignoreCase = true) && data.size > hdr) {
            val pcm = decodeFramedAdpcm(data, hdr, data.size - hdr)
            if (pcm.isNotEmpty()) audioTrack?.write(pcm, 0, pcm.size)
        }
        if (ttl > 1) { val rel = data.copyOf(); rel.set(1, (ttl - 1).toByte()); floodPacket(rel, srcAddr) }
    }
    private val gattServerCb = object : BluetoothGattServerCallback() {
        override fun onConnectionStateChange(d: BluetoothDevice, s: Int, ns: Int) {
            if (ns == BluetoothProfile.STATE_CONNECTED) connectedCentrals.put(d.address, d)
            else if (ns == BluetoothProfile.STATE_DISCONNECTED) { connectedCentrals.remove(d.address); bleBusyUntil.remove(d.address) }
        }
        override fun onNotificationSent(d: BluetoothDevice, status: Int) { bleBusyUntil.remove(d.address) }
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
        override fun onScanResult(cbType: Int, res: android.bluetooth.le.ScanResult) {
            val dev = res.device ?: return; val addr = dev.address ?: return
            addrRssi.put(addr, res.rssi)
            if (connectedGatts.containsKey(addr)) return
            val now = System.currentTimeMillis()
            if (now - (connectingAddrs.get(addr) ?: 0L) < 5000L) return
            connectingAddrs.put(addr, now)
            val gattCb = object : BluetoothGattCallback() {
                override fun onConnectionStateChange(g: BluetoothGatt, s: Int, ns: Int) {
                    if (ns == BluetoothProfile.STATE_CONNECTED) {
                        connectedGatts.put(addr, g)
                        g.requestConnectionPriority(BluetoothGatt.CONNECTION_PRIORITY_HIGH)
                        g.requestMtu(247)
                    } else if (ns == BluetoothProfile.STATE_DISCONNECTED) {
                        connectedGatts.remove(addr); clientChars.remove(addr)
                        connectingAddrs.remove(addr); bleBusyUntil.remove(addr)
                        try { g.close() } catch (_: Exception) {}
                    }
                }
                override fun onMtuChanged(g: BluetoothGatt, mtu: Int, s: Int) { g.discoverServices() }
                override fun onServicesDiscovered(g: BluetoothGatt, s: Int) {
                    val ch = g.getService(SERVICE_UUID)?.getCharacteristic(CHAR_UUID) ?: return
                    clientChars.put(addr, ch); g.setCharacteristicNotification(ch, true)
                    val cccd = ch.getDescriptor(CCCD_UUID) ?: return
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
                        g.writeDescriptor(cccd, BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE)
                    else { @Suppress("DEPRECATION") cccd.value = BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE; @Suppress("DEPRECATION") g.writeDescriptor(cccd) }
                }
                override fun onCharacteristicWrite(g: BluetoothGatt, c: BluetoothGattCharacteristic, s: Int) { bleBusyUntil.remove(addr) }
                override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic, v: ByteArray) { handlePacket(v, addr) }
                @Deprecated("Deprecated in Java")
                override fun onCharacteristicChanged(g: BluetoothGatt, c: BluetoothGattCharacteristic) { c.value?.let { handlePacket(it, addr) } }
                override fun onDescriptorWrite(g: BluetoothGatt, d: BluetoothGattDescriptor, s: Int) {
                    val pid = Random.nextInt(Int.MAX_VALUE) + 1; markSeen(pid)
                    sendBleToAddr(addr, buildPacket(0x01, MAX_TTL, pid, endpointName.startsWith("GW:"), endpointName, activeChannel, buildHelloPayload()))
                }
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O)
                dev.connectGatt(reactCtx, false, gattCb, BluetoothDevice.TRANSPORT_LE, BluetoothDevice.PHY_LE_1M_MASK or BluetoothDevice.PHY_LE_CODED_MASK)
            else dev.connectGatt(reactCtx, false, gattCb, BluetoothDevice.TRANSPORT_LE)
        }
    }
    private val advCb = object : AdvertiseCallback() {}

    private fun tearDownP2p() {
        p2pNetCallback?.let {
            try { (reactCtx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager)?.unregisterNetworkCallback(it) } catch (_: Exception) {}
        }
        p2pNetCallback = null; boundP2pNetwork = null; joinedPeerSsid = ""
        if (p2pGroupActive) {
            try { p2pChannel?.let { ch -> p2pManager?.removeGroup(ch, null) } } catch (_: Exception) {}
        }
        p2pGroupActive = false; p2pCreating = false; p2pGroupSsid = ""; p2pGroupPass = ""
    }

    private fun tearDownBle() {
        tearDownP2p()
        try { advertiser?.stopAdvertising(advCb) } catch (_: Exception) {}; advertiser = null
        try { scanner?.stopScan(scanCb) } catch (_: Exception) {}; scanner = null
        try { udpSocket?.close() } catch (_: Exception) {}; udpSocket = null
        for ((_, g) in connectedGatts) { try { g.close() } catch (_: Exception) {} }
        connectedGatts.clear(); clientChars.clear(); connectedCentrals.clear()
        connectingAddrs.clear(); bleBusyUntil.clear(); addrRssi.clear()
        try { gattServer?.close() } catch (_: Exception) {}; gattServer = null; meshChar = null
    }

    @ReactMethod
    fun startMeshNode(name: String, advertise: Boolean, discover: Boolean, promise: Promise) {
        if (running) {
            if (name == endpointName) { promise.resolve(true); return }
            running = false; tearDownBle()
            try { audioTrack?.stop(); audioTrack?.release() } catch (_: Exception) {}; audioTrack = null
        }
        endpointName = name; running = true
        peers.clear(); seenIds.clear(); seenQueue.clear(); resetCodec()
        try {
            p2pManager = reactCtx.applicationContext.getSystemService(Context.WIFI_P2P_SERVICE) as? WifiP2pManager
            p2pChannel = p2pManager?.initialize(reactCtx.applicationContext, Looper.getMainLooper(), null)

            try {
                val sock = DatagramSocket(null).apply { reuseAddress = true; bind(InetSocketAddress(UDP_PORT)) }
                udpSocket = sock
                Thread {
                    val rxBuf = ByteArray(1024); val pkt = DatagramPacket(rxBuf, rxBuf.size)
                    while (running && !sock.isClosed) {
                        try { sock.receive(pkt); handlePacket(rxBuf.copyOf(pkt.length), pkt.address?.hostAddress ?: "udp") } catch (_: Exception) {}
                    }
                }.start()
            } catch (_: Exception) {}

            btManager = reactCtx.getSystemService(Context.BLUETOOTH_SERVICE) as? BluetoothManager
            val adapter = btManager?.adapter
            gattServer = btManager?.openGattServer(reactCtx, gattServerCb)
            val svc = BluetoothGattService(SERVICE_UUID, BluetoothGattService.SERVICE_TYPE_PRIMARY)
            val ch = BluetoothGattCharacteristic(CHAR_UUID,
                BluetoothGattCharacteristic.PROPERTY_READ or BluetoothGattCharacteristic.PROPERTY_WRITE_NO_RESPONSE or BluetoothGattCharacteristic.PROPERTY_NOTIFY,
                BluetoothGattCharacteristic.PERMISSION_READ or BluetoothGattCharacteristic.PERMISSION_WRITE)
            ch.addDescriptor(BluetoothGattDescriptor(CCCD_UUID, BluetoothGattDescriptor.PERMISSION_WRITE or BluetoothGattDescriptor.PERMISSION_READ))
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
                val scanBuilder = ScanSettings.Builder().setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    scanBuilder.setLegacy(false).setPhy(ScanSettings.PHY_LE_ALL_SUPPORTED)
                }
                scanner?.startScan(listOf(ScanFilter.Builder().setServiceUuid(ParcelUuid(SERVICE_UUID)).build()),
                    scanBuilder.build(), scanCb)
            }
            val minOut = maxOf(AudioTrack.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT), 1920)
            audioTrack = AudioTrack.Builder()
                .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION).setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                .setAudioFormat(AudioFormat.Builder().setEncoding(AudioFormat.ENCODING_PCM_16BIT).setSampleRate(SAMPLE_RATE).setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build())
                .setBufferSizeInBytes(minOut).setTransferMode(AudioTrack.MODE_STREAM).build()
            audioTrack?.play()

            Thread {
                while (running) {
                    try { Thread.sleep(2500) } catch (_: Exception) { break }
                    if (!running) break
                    val pid = Random.nextInt(Int.MAX_VALUE) + 1; markSeen(pid)
                    floodPacket(buildPacket(0x01, MAX_TTL, pid, endpointName.startsWith("GW:"), endpointName, activeChannel, buildHelloPayload()))
                    emitPeers()
                }
            }.start()

            Thread {
                val recBuf = maxOf(AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT), 1280)
                var rec: AudioRecord? = null; val pcm = ShortArray(FRAME_SAMPLES)
                while (running) {
                    if ((micLive || loopbackActive) && (activeChannel.isNotEmpty() || loopbackActive)) {
                        if (rec == null) {
                            try {
                                resetCodec()
                                rec = AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, recBuf)
                                rec.startRecording()
                            } catch (_: Exception) { rec = null }
                        }
                        val read = try { rec?.read(pcm, 0, pcm.size) ?: -1 } catch (_: Exception) { -1 }
                        if (read > 0) {
                            if (loopbackActive) audioTrack?.write(pcm, 0, read)
                            else {
                                val pid = Random.nextInt(Int.MAX_VALUE) + 1; markSeen(pid)
                                floodPacket(buildPacket(0x02, MAX_TTL, pid, endpointName.startsWith("GW:"), endpointName, activeChannel, encodeFramedAdpcm(pcm, read)))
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

    @ReactMethod fun setActiveMeshChannel(ch: String, tx: Boolean, p: Promise) {
        activeChannel = ch; micLive = tx
        if (!tx) { bleBusyUntil.clear() }
        p.resolve(true)
    }
    @ReactMethod fun startLoopbackTest(en: Boolean, p: Promise) { loopbackActive = en; p.resolve(true) }
    @ReactMethod fun stopMeshNode(p: Promise) {
        running = false; micLive = false; loopbackActive = false; tearDownBle()
        try { audioTrack?.stop(); audioTrack?.release() } catch (_: Exception) {}; audioTrack = null
        peers.clear(); emitPeers(); p.resolve(true)
    }
}