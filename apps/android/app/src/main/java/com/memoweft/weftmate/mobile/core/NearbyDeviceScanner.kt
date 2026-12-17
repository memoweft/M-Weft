package com.memoweft.weftmate.mobile.core

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.util.Collections

data class NearbyComputer(
    val id: String,
    val name: String,
    val origin: String,
    val source: String, // "lan-udp" | "lan-mdns" | "cloud"
    val online: Boolean = true,
    val latencyMs: Int? = null,
    val hostId: String = "",
)

/**
 * Discovers nearby M-Weft computers on the same Wi-Fi LAN using:
 *  1) UDP LAN broadcast beacon (port 41778, zero extra permissions)
 *  2) Android NsdManager (mDNS `_mweft._tcp.`)
 * Merges seamlessly with Cloud online computers.
 */
object NearbyDeviceScanner {
    const val UDP_DISCOVERY_PORT = 41778
    private const val DISCOVERY_MAGIC = "MWEFT_DISCOVER_V1"

    suspend fun scanLanComputers(context: Context, timeoutMs: Long = 2_400L): List<NearbyComputer> = withContext(Dispatchers.IO) {
        val found = Collections.synchronizedMap(LinkedHashMap<String, NearbyComputer>())

        // 1) Start NsdManager mDNS discovery in background
        val nsd = runCatching { context.getSystemService(Context.NSD_SERVICE) as NsdManager }.getOrNull()
        var nsdListener: NsdManager.DiscoveryListener? = null
        if (nsd != null) {
            val listener = object : NsdManager.DiscoveryListener {
                override fun onDiscoveryStarted(regType: String?) = Unit
                override fun onServiceFound(serviceInfo: NsdServiceInfo?) {
                    val info = serviceInfo ?: return
                    @Suppress("DEPRECATION")
                    nsd.resolveService(info, object : NsdManager.ResolveListener {
                        override fun onResolveFailed(si: NsdServiceInfo?, errorCode: Int) = Unit
                        override fun onServiceResolved(resolved: NsdServiceInfo?) {
                            val r = resolved ?: return
                            @Suppress("DEPRECATION")
                            val ip = r.host?.hostAddress ?: return
                            val port = r.port.takeIf { it > 0 } ?: 18186
                            val origin = "http://$ip:$port"
                            val name = r.serviceName?.removePrefix("M-Weft-")?.ifBlank { ip } ?: ip
                            found[origin] = NearbyComputer(
                                id = "mdns:$origin",
                                name = name,
                                origin = origin,
                                source = "lan-mdns",
                                online = true,
                            )
                        }
                    })
                }
                override fun onServiceLost(serviceInfo: NsdServiceInfo?) = Unit
                override fun onDiscoveryStopped(serviceType: String?) = Unit
                override fun onStartDiscoveryFailed(serviceType: String?, errorCode: Int) = Unit
                override fun onStopDiscoveryFailed(serviceType: String?, errorCode: Int) = Unit
            }
            nsdListener = listener
            runCatching { nsd.discoverServices("_mweft._tcp.", NsdManager.PROTOCOL_DNS_SD, listener) }
        }

        // 2) Send UDP broadcast probe on LAN
        runCatching {
            DatagramSocket().use { socket ->
                socket.broadcast = true
                socket.soTimeout = 450
                val payload = DISCOVERY_MAGIC.toByteArray(Charsets.UTF_8)
                val sentAt = System.currentTimeMillis()
                val packet = DatagramPacket(payload, payload.size, InetAddress.getByName("255.255.255.255"), UDP_DISCOVERY_PORT)
                socket.send(packet)

                val deadline = System.currentTimeMillis() + timeoutMs
                val buf = ByteArray(2048)
                while (System.currentTimeMillis() < deadline) {
                    val reply = DatagramPacket(buf, buf.size)
                    try {
                        socket.receive(reply)
                        val rtt = (System.currentTimeMillis() - sentAt).toInt().coerceAtLeast(1)
                        val text = String(reply.data, 0, reply.length, Charsets.UTF_8).trim()
                        val json = runCatching { JSONObject(text) }.getOrNull() ?: continue
                        if (json.optString("service") != "m-weft-host") continue
                        val ip = reply.address?.hostAddress ?: continue
                        val port = json.optInt("port", 18186)
                        val origin = json.optString("origin").takeIf { it.startsWith("http") } ?: "http://$ip:$port"
                        val name = json.optString("hostName").ifBlank { ip }
                        val hostId = json.optString("hostId")
                        found[origin] = NearbyComputer(
                            id = "udp:$origin",
                            name = name,
                            origin = origin,
                            source = "lan-udp",
                            online = true,
                            latencyMs = rtt,
                            hostId = hostId,
                        )
                    } catch (_: java.net.SocketTimeoutException) {
                        // continue until deadline
                    }
                }
            }
        }.onFailure {
            RuntimeLog.w("Nearby", "局域网 UDP 发现受限: ${it.message}")
        }

        if (nsd != null && nsdListener != null) {
            delay(150)
            runCatching { nsd.stopServiceDiscovery(nsdListener) }
        }

        val list = found.values.toList()
        RuntimeLog.i("Nearby", "局域网扫描完成，发现 ${list.size} 台附近电脑")
        list
    }
}
