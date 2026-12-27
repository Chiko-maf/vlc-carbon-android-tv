package com.vlccarbon.tv

import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.NetworkInterface
import java.util.concurrent.atomic.AtomicBoolean

object JellyfinDiscovery {
    private const val DISCOVERY_PORT = 7359
    private const val DISCOVERY_MSG = "Who is JellyfinServer?"

    fun discover(timeoutMs: Int = 2500, cancelFlag: AtomicBoolean? = null): JSONArray {
        val found = LinkedHashMap<String, JSONObject>()
        var socket: DatagramSocket? = null
        try {
            socket = DatagramSocket().apply {
                broadcast = true
                soTimeout = 350
            }
            val payload = DISCOVERY_MSG.toByteArray(Charsets.UTF_8)

            runCatching {
                val globalAddr = InetAddress.getByName("255.255.255.255")
                socket.send(DatagramPacket(payload, payload.size, globalAddr, DISCOVERY_PORT))
            }

            runCatching {
                val ifaces = NetworkInterface.getNetworkInterfaces()
                while (ifaces.hasMoreElements()) {
                    val iface = ifaces.nextElement()
                    if (!iface.isUp || iface.isLoopback) continue
                    for (ia in iface.interfaceAddresses) {
                        val bcast = ia.broadcast ?: continue
                        runCatching {
                            socket.send(DatagramPacket(payload, payload.size, bcast, DISCOVERY_PORT))
                        }
                    }
                }
            }

            val deadline = System.currentTimeMillis() + timeoutMs
            val buf = ByteArray(4096)
            while (System.currentTimeMillis() < deadline) {
                if (cancelFlag?.get() == true) break
                val packet = DatagramPacket(buf, buf.size)
                try {
                    socket.receive(packet)
                    val text = String(packet.data, 0, packet.length, Charsets.UTF_8).trim()
                    val obj = JSONObject(text)
                    val address = obj.optString("Address").trim().trimEnd('/')
                    if (address.isNotEmpty()) {
                        val key = obj.optString("Id").ifEmpty { address }
                        found[key] = JSONObject().apply {
                            put("id", key)
                            put("name", obj.optString("Name", "Jellyfin Server"))
                            put("url", address)
                        }
                    }
                } catch (_: Exception) {
                }
            }
        } catch (_: Exception) {
        } finally {
            runCatching { socket?.close() }
        }

        val arr = JSONArray()
        for (item in found.values) arr.put(item)
        return arr
    }
}
