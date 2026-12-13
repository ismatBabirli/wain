package com.wainhq.wain.net

import com.wainhq.wain.store.serverId
import com.wainhq.wain.wire.WainError
import com.wainhq.wain.wire.SERVE_PROTOCOL
import com.wainhq.wain.wire.Welcome
import com.wainhq.wain.wire.decodeOrNull
import com.wainhq.wain.wire.get
import com.wainhq.wain.wire.int
import com.wainhq.wain.wire.jsonOf
import com.wainhq.wain.wire.message
import com.wainhq.wain.wire.str
import com.wainhq.wain.wire.wireJson
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

/**
 * A TLS factory offering the hybrid X25519MLKEM768 group first (#457).
 *
 * The platform's Conscrypt has ML-KEM in its BoringSSL but no Java way to ask
 * for the group, so every handshake falls back to classic X25519. The bundled
 * Conscrypt (`org.conscrypt`, a different package from the platform's
 * `com.android.org.conscrypt`, so nothing collides) exposes named groups:
 * offer the hybrid first, classic groups after it, so a pre-hybrid server
 * still connects. Trust stays the platform's own chain validation.
 * Any failure to build it — an old platform without the native library —
 * falls back to the platform factory unchanged.
 */
private val pqGroups = arrayOf("X25519MLKEM768", "X25519", "P-256", "P-384", "P-521")

private fun platformTrust(): X509TrustManager =
    TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm())
        .apply { init(null as java.security.KeyStore?) }
        .trustManagers.filterIsInstance<X509TrustManager>().first()

private fun pqSocketFactory(trust: X509TrustManager): SSLSocketFactory =
    runCatching {
        org.conscrypt.Conscrypt.checkAvailability()
        val context = SSLContext.getInstance("TLS", org.conscrypt.Conscrypt.newProvider())
        context.init(null, arrayOf(trust), null)
        context.socketFactory.also { org.conscrypt.Conscrypt.setNamedGroups(it, pqGroups) }
    }.getOrElse { SSLContext.getDefault().socketFactory }

/** A client on the hybrid-first factory trusting `trust`; `http` is this with the platform's own. */
fun httpWith(trust: X509TrustManager): OkHttpClient = OkHttpClient.Builder()
    .sslSocketFactory(pqSocketFactory(trust), trust)
    .connectTimeout(12, TimeUnit.SECONDS)
    .readTimeout(0, TimeUnit.SECONDS)
    // No pingInterval: each Connection probes its own socket, since a relay answers pings for the machine behind it.
    .build()

/** One HTTP client for every socket and file read, so connections and their pools are shared. */
val http: OkHttpClient = httpWith(platformTrust())

/** Why a server is not connected, in the terms its cure needs. */
sealed interface Problem {
    data object Offline : Problem
    data class Unreachable(val reason: String) : Problem
    /** The token was refused, or none is saved. */
    data object Auth : Problem
    data object ServerOlder : Problem
    data object ServerNewer : Problem
    data object BadAddress : Problem
    data class Other(val reason: String) : Problem

    /** Whether trying again later could help, which decides waiting against stopping. */
    val retries: Boolean get() = this is Offline || this is Unreachable || this is Other

    companion object {
        /** `judge_hello`'s refusals are sentences; the version one names which side to update. */
        fun of(error: Throwable, online: Boolean): Problem {
            if (error is WainError) {
                val m = error.message ?: ""
                return when {
                    m == "wrong token" -> Auth
                    m.contains("serve protocol") -> if (m.contains("update the Wain app")) ServerNewer else ServerOlder
                    else -> Other(m)
                }
            }
            return if (!online) Offline else Unreachable(error.message ?: "Unreachable")
        }
    }
}

sealed interface ConnState {
    /** `attempt` counts tries since the last good connection; past zero it is a reconnect. */
    data class Connecting(val attempt: Int) : ConnState
    data object Connected : ConnState
    /** Backing off, and trying again at `until` (epoch ms) on its own. */
    data class Waiting(val problem: Problem, val until: Long) : ConnState
    /** Stopped: waiting cannot fix a refused token or a version apart. Retry asks again. */
    data class Failed(val problem: Problem) : ConnState
}

/** A reply frame: its `ok` value and the frame whole, which the store files as a transcript's cache. */
class Reply(val ok: JsonElement, val raw: String, val err: JsonElement?)

/**
 * One WebSocket to one `wain-serve`, reconnecting on its own. Every field is touched on the
 * main thread; OkHttp's callbacks parse off it and hop over.
 */
class Connection(
    val serverId: String,
    url: String,
    token: String,
    private val scope: CoroutineScope,
    private val online: () -> Boolean,
) {
    var url: String = url
        private set
    var token: String = token
        private set
    /** A machine the server at `url` shares, by its id there: the socket and `/file` reach it through that server. */
    var via: String? = null
    var welcome: Welcome? = null
        private set
    var onEvent: (name: String, frame: JsonObject) -> Unit = { _, _ -> }
    /** The saved address moved to a new one the server now serves at (#423), proved by its welcome. */
    var onAddress: (String) -> Unit = {}
    var onState: (ConnState) -> Unit = {}
    /** A server browser's frame (#168): `0xFE`, then its header and JPEG, on the main thread. */
    var onFrame: (ByteArray) -> Unit = {}

    var connected = false
        private set
    private var socket: WebSocket? = null
    /** Set by a problem that will not clear on its own, so coming back to the front does not ask again. */
    private var stopped = false
    private var attempt = 0
    private var generation = 0
    private var retry = 1.0
    private var nextId = 1
    private val waiting = mutableMapOf<Int, CompletableDeferred<Reply>>()
    /** Probes sent, the newest one answered, and the newest one a frame came in after. */
    private var probed = 0
    private var answered = 0
    private var framed = 0
    /** Each probe's call id, to its number. */
    private val probes = mutableMapOf<Int, Int>()
    /** Whether this round of tries has already dialled the relay name the token derives, and what it replaced. */
    private var triedDerived = false
    private var pendingOriginal: String? = null

    /**
     * Connects on launch and whenever the app comes back to the front. A socket reading connected
     * is probed instead: the server can have dropped it while the phone slept, leaving this side
     * open and silent, and the reconnect is what re-reads the index and every open transcript.
     */
    fun resume() {
        if (connected) probe(5_000, frames = false) else if (!stopped) connect()
    }

    /** Connects now, whatever it was waiting on; a connected socket is probed, as on resume. */
    fun retryNow() {
        if (connected) probe(5_000, frames = false) else connect()
    }

    /** For a refused token: the next connect sends this one. */
    fun update(token: String) {
        this.token = token
        connect()
    }

    fun stop() {
        generation++
        socket?.cancel()
        socket = null
        drop("Disconnected")
    }

    private fun connect() {
        generation++
        val gen = generation
        socket?.cancel()
        drop("Reconnecting")
        stopped = false
        val address = socketUrl(url)
        if (address == null) {
            stopped = true
            onState(ConnState.Failed(Problem.BadAddress))
            return
        }
        onState(ConnState.Connecting(attempt))
        val request = Request.Builder().url(address).build()
        socket = http.newWebSocket(request, Listener(gen))
        // A host that drops packets would hold the handshake; past this the attempt counts as unreachable.
        scope.launch {
            delay(12_000)
            if (gen == generation && !connected) socket?.cancel()
        }
    }

    private inner class Listener(val gen: Int) : WebSocketListener() {
        private var welcomed = false

        override fun onOpen(webSocket: WebSocket, response: Response) {
            val hello = jsonOf("v" to SERVE_PROTOCOL, "token" to token, "via" to via)
            val fields = hello.filterValues { it != JsonNull }
            webSocket.send(JsonObject(fields).toString())
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            val frame = runCatching { wireJson.parseToJsonElement(text) as? JsonObject }.getOrNull() ?: return
            scope.launch(Dispatchers.Main.immediate) {
                if (gen != generation) return@launch
                if (!welcomed) {
                    welcomed = true
                    frame["err"]?.let { return@launch failed(WainError(it.message)) }
                    welcome = decodeOrNull<Welcome>(frame)
                    // A name derived from the token (#423) is only this server where
                    // its welcome hashes to that token; anywhere else the saved
                    // address stands and this socket is dropped.
                    val original = pendingOriginal
                    if (original != null && via == null) {
                        pendingOriginal = null
                        if (welcome?.identity != serverId(token)) {
                            url = original
                            return@launch failed(WainError("The server at the derived address is not this one"))
                        }
                        onAddress(url)
                    } else if (via == null && migratable(url)) {
                        val w = welcome
                        val served = w?.remoteAddress
                        if (served != null && (w?.identity == null || w.identity == serverId(token)) &&
                            served.lowercase() != url.lowercase()) {
                            // Reached by any route, the server says where it now
                            // serves publicly: a saved address from its previous
                            // provider follows it (#423).
                            url = served
                            onAddress(served)
                        }
                    }
                    triedDerived = false
                    pendingOriginal = null
                    connected = true
                    retry = 1.0
                    attempt = 0
                    onState(ConnState.Connected)
                    keepAlive(gen)
                    return@launch
                }
                framed = probed
                route(frame, text)
            }
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            // The phone sends no `deflate` in its hello, so a binary frame is only ever a browser's.
            if (bytes.size == 0 || bytes[0] != 0xFE.toByte()) return
            val data = bytes.toByteArray()
            scope.launch(Dispatchers.Main.immediate) {
                if (gen == generation && welcomed) onFrame(data)
            }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            scope.launch(Dispatchers.Main.immediate) {
                if (gen == generation) failed(Exception("Disconnected"))
            }
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            scope.launch(Dispatchers.Main.immediate) { if (gen == generation) failed(t) }
        }
    }

    private fun failed(error: Throwable) {
        // A refusal arrives as a message and then a close; only the first may decide what comes next.
        val gen = ++generation
        socket?.cancel()
        drop(error.message ?: "Disconnected")
        val problem = Problem.of(error, online())
        if (!problem.retries) {
            stopped = true
            onState(ConnState.Failed(problem))
            return
        }
        // The saved address may be a previous provider's, already gone: the
        // relay name this token derives is tried at once, and only its
        // welcome adopts it (above) (#423). A derived dial that answered
        // nothing puts the saved address back first, so no later retry is
        // stranded on the derived name.
        val original = pendingOriginal
        if (original != null) {
            pendingOriginal = null
            url = original
        } else if (!triedDerived && via == null && migratable(url)) {
            val derived = derivedRelayUrl(token)
            if (derived != null && derived.lowercase() != url.lowercase()) {
                triedDerived = true
                pendingOriginal = url
                url = derived
                connect()
                return
            }
        }
        val wait = retry
        retry = minOf(retry * 2, 30.0)
        attempt++
        onState(ConnState.Waiting(problem, System.currentTimeMillis() + (wait * 1000).toLong()))
        scope.launch {
            delay((wait * 1000).toLong())
            if (gen == generation) {
                triedDerived = false
                connect()
            }
        }
    }

    /** Keeps a tunnel from idling the socket out, and finds a dead one. */
    private fun keepAlive(gen: Int) = scope.launch {
        while (gen == generation) {
            delay(25_000)
            if (gen == generation) probe(15_000, frames = true)
        }
    }

    /**
     * Asks for `live_state` and cancels the socket when no answer comes in time, which fails it and
     * reconnects: a socket whose far end vanished without a close fails nothing, its replies just
     * never come. A command, not a WebSocket ping, which OkHttp cannot send on demand and a relay
     * answers itself. `frames` lets any frame count, for a reply queued behind a long tail on a slow
     * link; never on coming back, when frames held while away arrive first.
     */
    private fun probe(withinMs: Long, frames: Boolean) {
        val ws = socket ?: return
        if (!connected) return
        val gen = generation
        val n = ++probed
        val id = nextId++
        probes[id] = n
        // A refused send means the socket is already closing, and its failure reconnects.
        if (!ws.send(jsonOf("id" to id, "cmd" to "live_state", "args" to JsonObject(emptyMap())).toString())) return
        scope.launch {
            delay(withinMs)
            probes.remove(id)
            if (gen == generation && connected && maxOf(answered, if (frames) framed else 0) < n) ws.cancel()
        }
    }

    private fun route(frame: JsonObject, raw: String) {
        val id = frame["id"].int
        // Any reply answers a probe, an error included: a server that refuses the command still heard it.
        id?.let(probes::remove)?.let { answered = maxOf(answered, it); return }
        if (id != null) {
            waiting.remove(id)?.complete(Reply(frame["ok"] ?: JsonNull, raw, frame["err"]))
            return
        }
        frame["event"].str?.let { onEvent(it, frame) }
    }

    /** Sends a command and waits for nothing: terminal keys, in the order typed (#271). */
    fun send(cmd: String, args: JsonObject = JsonObject(emptyMap())) {
        if (!connected) return
        socket?.send(jsonOf("id" to nextId++, "cmd" to cmd, "args" to args).toString())
    }

        /** Says a browser frame was painted, so the server sends the next. */
    fun ack(seq: Long) {
        if (connected) socket?.send("{\"ack\":$seq}")
    }

    /** Fails every call waiting on a socket that is gone, so nothing hangs. */
    private fun drop(reason: String) {
        connected = false
        probes.clear()
        val pending = waiting.values.toList()
        waiting.clear()
        pending.forEach { it.completeExceptionally(WainError(reason)) }
    }

    /**
     * Calls a server command, with arguments named as the desktop's `invoke` names them.
     * `timeoutMs` is how long a silent socket may hold the call.
     */
    suspend fun call(cmd: String, args: JsonObject = JsonObject(emptyMap()), timeoutMs: Long = 60_000): Reply {
        val ws = socket
        if (!connected || ws == null) throw WainError("Not connected")
        val id = nextId++
        val deferred = CompletableDeferred<Reply>()
        waiting[id] = deferred
        val frame = jsonOf("id" to id, "cmd" to cmd, "args" to args).toString()
        if (!ws.send(frame)) {
            waiting.remove(id)
            throw WainError("Not connected")
        }
        val reply = withTimeoutOrNull(timeoutMs) { deferred.await() }
        if (reply == null) {
            waiting.remove(id)
            throw WainError("The server took too long to answer $cmd")
        }
        reply.err?.let { throw WainError(it.message) }
        return reply
    }

    /** The server's HTTP origin, for `/file`. */
    val httpBase: String? get() = socketUrl(url)?.let { httpOf(it) }
}

/** An address as a reader types it — `host:port`, `http(s)://`, `ws(s)://` — as the URL the socket opens. */
fun socketUrl(text: String): String? {
    val s = text.trim()
    val url = when {
        s.startsWith("http://") -> "ws://" + s.removePrefix("http://")
        s.startsWith("https://") -> "wss://" + s.removePrefix("https://")
        s.startsWith("ws://") || s.startsWith("wss://") -> s
        else -> "ws://$s"
    }
    return if (httpOf(url).toHttpUrlOrNull()?.host.isNullOrEmpty()) null else url
}

/** `ws` → `http`, `wss` → `https`, trailing slash dropped. */
fun httpOf(socket: String): String = when {
    socket.startsWith("wss://") -> "https://" + socket.removePrefix("wss://")
    socket.startsWith("ws://") -> "http://" + socket.removePrefix("ws://")
    else -> socket
}.trimEnd('/')

/** A connect line is `<address> <64-hex token>`, what `wain server tunnel on` prints. */
fun parseConnectLine(text: String): Pair<String, String>? {
    val parts = text.trim().split(Regex("\\s+"))
    if (parts.size != 2 || parts[1].length != 64 || !parts[1].all { it.isDigit() || it.lowercaseChar() in 'a'..'f' }) return null
    return parts[0] to parts[1]
}

/** What a pairing QR carries: `wain://connect?url=…&token=…&name=…`. */
data class PairLink(val url: String, val token: String, val name: String?) {
    companion object {
        fun parse(text: String): PairLink? {
            val uri = runCatching { android.net.Uri.parse(text.trim()) }.getOrNull() ?: return null
            if (uri.scheme != "wain" || uri.host != "connect") return null
            val (url, token) = parseConnectLine("${uri.getQueryParameter("url") ?: ""} ${uri.getQueryParameter("token") ?: ""}") ?: return null
            return PairLink(url, token, uri.getQueryParameter("name")?.takeIf { it.isNotEmpty() })
        }
    }
}
