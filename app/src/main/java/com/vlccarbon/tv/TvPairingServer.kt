package com.vlccarbon.tv

import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.OutputStream
import java.net.Inet4Address
import java.net.NetworkInterface
import java.net.ServerSocket
import java.net.Socket
import java.net.URLDecoder
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicBoolean

class TvPairingServer(
    private val onPairReceived: (JSONObject) -> Unit
) {
    private var serverSocket: ServerSocket? = null
    private var acceptThread: Thread? = null
    private val running = AtomicBoolean(false)
    var token: String = ""
        private set
    var port: Int = 0
        private set

    fun start(): JSONObject {
        stop()
        token = generateToken()
        val ss = runCatching { ServerSocket(8765) }.getOrElse { ServerSocket(0) }
        serverSocket = ss
        port = ss.localPort
        running.set(true)

        acceptThread = Thread {
            while (running.get()) {
                try {
                    val client = ss.accept()
                    Thread { handleClient(client) }.start()
                } catch (_: Exception) {
                    if (!running.get()) break
                }
            }
        }.apply {
            isDaemon = true
            start()
        }

        val ip = getLocalIpv4()
        val url = "http://$ip:$port/?t=$token"
        return JSONObject().apply {
            put("ip", ip)
            put("port", port)
            put("token", token)
            put("url", url)
        }
    }

    fun stop() {
        running.set(false)
        runCatching { serverSocket?.close() }
        serverSocket = null
        acceptThread = null
    }

    private fun handleClient(socket: Socket) {
        socket.use { s ->
            s.soTimeout = 6000
            val input = BufferedInputStream(s.getInputStream())
            val output = s.getOutputStream()

            val headerBytes = ArrayList<Byte>()
            var prev = -1
            var crlfCount = 0
            while (headerBytes.size < 16384) {
                val b = input.read()
                if (b == -1) break
                headerBytes.add(b.toByte())
                if (prev == '\r'.code && b == '\n'.code) {
                    crlfCount++
                    if (crlfCount == 2) break
                } else if (b != '\r'.code) {
                    crlfCount = 0
                }
                prev = b
            }

            if (headerBytes.isEmpty()) return
            val headerText = String(headerBytes.toByteArray(), Charsets.UTF_8)
            val lines = headerText.split("\r\n")
            if (lines.isEmpty()) return

            val reqParts = lines[0].split(" ")
            if (reqParts.size < 2) return
            val method = reqParts[0].uppercase()
            val fullTarget = reqParts[1]
            val path = fullTarget.substringBefore("?")
            val query = fullTarget.substringAfter("?", "")
            val params = parseQuery(query)

            var contentLength = 0
            for (i in 1 until lines.size) {
                val idx = lines[i].indexOf(":")
                if (idx > 0) {
                    val k = lines[i].substring(0, idx).trim().lowercase()
                    val v = lines[i].substring(idx + 1).trim()
                    if (k == "content-length") contentLength = v.toIntOrNull() ?: 0
                }
            }

            if (params["t"] != token) {
                writeResponse(output, 403, "application/json", """{"error":"Invalid or expired pairing token"}""")
                return
            }

            if (method == "GET" && path == "/") {
                writeResponse(output, 200, "text/html; charset=utf-8", buildPairingHtml(token))
                return
            }

            if (method == "POST" && (path == "/pair" || path == "/quickconnect")) {
                val bodyBuf = ByteArray(contentLength.coerceAtMost(32768))
                var readTotal = 0
                while (readTotal < bodyBuf.size) {
                    val r = input.read(bodyBuf, readTotal, bodyBuf.size - readTotal)
                    if (r <= 0) break
                    readTotal += r
                }
                val bodyStr = String(bodyBuf, 0, readTotal, Charsets.UTF_8)
                val json = runCatching { JSONObject(bodyStr) }.getOrNull()
                if (json == null || json.optString("url").trim().isEmpty()) {
                    writeResponse(output, 400, "application/json", """{"error":"Server URL is required"}""")
                    return
                }
                json.put("mode", if (path == "/quickconnect") "quickconnect" else "password")
                onPairReceived(json)
                writeResponse(output, 200, "application/json", """{"ok":true}""")
                return
            }

            writeResponse(output, 404, "text/plain", "Not Found")
        }
    }

    private fun writeResponse(out: OutputStream, status: Int, contentType: String, body: String) {
        val reason = when (status) {
            200 -> "OK"
            400 -> "Bad Request"
            403 -> "Forbidden"
            else -> "Not Found"
        }
        val bytes = body.toByteArray(Charsets.UTF_8)
        val headers = buildString {
            append("HTTP/1.1 $status $reason\r\n")
            append("Content-Type: $contentType\r\n")
            append("Content-Length: ${bytes.size}\r\n")
            append("Connection: close\r\n")
            append("Cache-Control: no-store\r\n\r\n")
        }
        out.write(headers.toByteArray(Charsets.UTF_8))
        out.write(bytes)
        out.flush()
    }

    private fun parseQuery(q: String): Map<String, String> {
        val map = HashMap<String, String>()
        if (q.isBlank()) return map
        for (pair in q.split("&")) {
            val idx = pair.indexOf("=")
            if (idx > 0) {
                val k = URLDecoder.decode(pair.substring(0, idx), "UTF-8")
                val v = URLDecoder.decode(pair.substring(idx + 1), "UTF-8")
                map[k] = v
            }
        }
        return map
    }

    private fun generateToken(): String {
        val chars = "abcdef0123456789"
        val rnd = SecureRandom()
        return (1..12).map { chars[rnd.nextInt(chars.length)] }.joinToString("")
    }

    private fun getLocalIpv4(): String {
        var fallback = "127.0.0.1"
        runCatching {
            val ifaces = NetworkInterface.getNetworkInterfaces()
            while (ifaces.hasMoreElements()) {
                val iface = ifaces.nextElement()
                if (!iface.isUp || iface.isLoopback) continue
                val addrs = iface.inetAddresses
                while (addrs.hasMoreElements()) {
                    val addr = addrs.nextElement()
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        val host = addr.hostAddress ?: continue
                        if (addr.isSiteLocalAddress) return host
                        fallback = host
                    }
                }
            }
        }
        return fallback
    }

    private fun buildPairingHtml(tok: String): String = """
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Pair VLC Carbon TV</title>
<style>
  * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
  body { margin: 0; min-height: 100vh; background: #000; color: #f5f5f5; display: flex; align-items: center; justify-content: center; padding: 20px; }
  .card { width: 100%; max-width: 420px; background: #141414; border: 1px solid #2a2a2a; border-radius: 22px; padding: 24px; box-shadow: 0 20px 60px rgba(0,0,0,0.65); }
  h1 { margin: 0 0 6px; font-size: 22px; font-weight: 700; letter-spacing: -0.02em; }
  .sub { margin: 0 0 20px; color: #9a9a9a; font-size: 14px; }
  .tabs { display: flex; gap: 8px; background: #0a0a0a; padding: 5px; border-radius: 999px; margin-bottom: 18px; }
  .tab { flex: 1; border: none; background: transparent; color: #aaa; padding: 10px 12px; border-radius: 999px; font-weight: 600; font-size: 13px; cursor: pointer; }
  .tab.active { background: #ff5500; color: #fff; }
  label { display: block; font-size: 12px; color: #aaa; margin: 12px 0 6px; }
  input { width: 100%; background: #0c0c0c; border: 1px solid #2e2e2e; color: #fff; border-radius: 12px; padding: 12px 14px; font-size: 15px; outline: none; }
  input:focus { border-color: #ff5500; }
  button.submit { width: 100%; margin-top: 20px; border: none; background: #ff5500; color: #fff; padding: 14px; border-radius: 999px; font-size: 15px; font-weight: 700; cursor: pointer; }
  button.submit:disabled { opacity: 0.6; }
  .msg { margin-top: 14px; font-size: 13px; min-height: 20px; text-align: center; }
  .ok { color: #5bd68a; }
  .err { color: #ff6b6b; }
  .hidden { display: none; }
</style>
</head>
<body>
<div class="card">
  <h1>VLC Carbon TV</h1>
  <p class="sub">Send your Jellyfin server details directly to your TV.</p>
  <div class="tabs">
    <button class="tab active" id="tabPw" type="button">Password Sign-In</button>
    <button class="tab" id="tabQc" type="button">Quick Connect</button>
  </div>
  <form id="pairForm">
    <label for="url">Jellyfin Server URL</label>
    <input id="url" type="url" placeholder="http://192.168.1.10:8096" required autocomplete="url">
    <label for="name">Display Name (optional)</label>
    <input id="name" type="text" placeholder="Homelab">
    <div id="pwFields">
      <label for="user">Username</label>
      <input id="user" type="text" placeholder="chico" autocomplete="username">
      <label for="pass">Password</label>
      <input id="pass" type="password" placeholder="Password (leave blank if none)" autocomplete="current-password">
    </div>
    <button class="submit" id="sendBtn" type="submit">Send to TV</button>
    <div class="msg" id="msg"></div>
  </form>
</div>
<script>
  const token = "$tok";
  let mode = "password";
  const tabPw = document.getElementById("tabPw");
  const tabQc = document.getElementById("tabQc");
  const pwFields = document.getElementById("pwFields");
  const sendBtn = document.getElementById("sendBtn");
  const msg = document.getElementById("msg");

  function setMode(m) {
    mode = m;
    tabPw.classList.toggle("active", m === "password");
    tabQc.classList.toggle("active", m === "quickconnect");
    pwFields.classList.toggle("hidden", m !== "password");
    sendBtn.textContent = m === "password" ? "Sign In on TV" : "Launch Quick Connect on TV";
    msg.textContent = "";
  }
  tabPw.onclick = () => setMode("password");
  tabQc.onclick = () => setMode("quickconnect");

  document.getElementById("pairForm").onsubmit = async (e) => {
    e.preventDefault();
    const url = document.getElementById("url").value.trim().replace(/\/+$/, "");
    const name = document.getElementById("name").value.trim();
    const username = document.getElementById("user").value.trim();
    const password = document.getElementById("pass").value;
    if (!url) return;
    if (mode === "password" && !username) {
      msg.className = "msg err";
      msg.textContent = "Please enter your username.";
      return;
    }
    sendBtn.disabled = true;
    msg.className = "msg";
    msg.textContent = "Sending to TV...";
    try {
      const endpoint = mode === "password" ? "/pair" : "/quickconnect";
      const res = await fetch(endpoint + "?t=" + encodeURIComponent(token), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, name, username, password })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Failed to send");
      msg.className = "msg ok";
      msg.textContent = mode === "password"
        ? "Sent! Check your TV to finish signing in."
        : "Quick Connect launched on your TV!";
    } catch (err) {
      msg.className = "msg err";
      msg.textContent = err.message || "Connection failed.";
    } finally {
      sendBtn.disabled = false;
    }
  };
</script>
</body>
</html>
""".trimIndent()
}
