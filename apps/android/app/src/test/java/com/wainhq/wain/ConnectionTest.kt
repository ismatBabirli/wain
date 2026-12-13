package com.wainhq.wain

import com.wainhq.wain.net.ConnState
import com.wainhq.wain.net.Connection
import com.wainhq.wain.net.derivedRelayUrl
import com.wainhq.wain.net.migratable
import com.wainhq.wain.wire.wireJson
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.ByteString.Companion.toByteString
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/** The resume probe against a real socket: a server that stops answering is dropped, one that answers is kept. */
@OptIn(ExperimentalCoroutinesApi::class)
class ConnectionTest {
    private val main = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
    private val scope = CoroutineScope(SupervisorJob() + main)
    private val server = MockWebServer()
    private val opened = AtomicInteger()
    private val states = CopyOnWriteArrayList<ConnState>()

    @Before
    fun setUp() = Dispatchers.setMain(main)

    @After
    fun tearDown() {
        scope.cancel()
        server.shutdown()
        // OkHttp delivers a stopped socket's close on its own thread, which hops through
        // Dispatchers.Main; resetting Main while that hop reads it throws.
        Thread.sleep(500)
        Dispatchers.resetMain()
        main.close()
    }

    /** A `wain-serve` stand-in: welcomes each socket, then answers `live_state` with what `reply` makes of the socket's number and the call id. */
    private fun serve(reply: (socket: Int, id: Int) -> String?) {
        repeat(3) {
            server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
                var n = 0
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    n = opened.incrementAndGet()
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    val frame = wireJson.parseToJsonElement(text).jsonObject
                    if ("token" in frame) return run { webSocket.send("""{"version":"test"}""") }
                    if (frame["cmd"]?.jsonPrimitive?.content != "live_state") return
                    reply(n, frame["id"]!!.jsonPrimitive.int)?.let { webSocket.send(it) }
                }
            }))
        }
        server.start()
    }

    private fun connect(): Connection = runBlocking {
        val c = Connection("test", "http://127.0.0.1:${server.port}", "t", scope) { true }
        c.onState = { states += it }
        withContext(main) { c.resume() }
        waitFor(5_000) { states.lastOrNull() == ConnState.Connected }
        c
    }

    private fun waitFor(ms: Long, done: () -> Boolean) {
        val until = System.currentTimeMillis() + ms
        while (!done() && System.currentTimeMillis() < until) Thread.sleep(50)
    }

    @Test
    fun aSilentSocketIsReconnectedOnResume() = runBlocking {
        // The first socket goes quiet, as one the server dropped while the phone slept does.
        serve { socket, id -> if (socket == 1) null else """{"id":$id,"ok":{}}""" }
        val c = connect()
        val before = states.size
        withContext(main) { c.resume() }
        waitFor(9_000) { opened.get() == 2 && states.lastOrNull() == ConnState.Connected }
        val after = states.drop(before)
        assertEquals(2, opened.get())
        assertTrue("dropped, then back: $after", after.first() is ConnState.Waiting && after.last() == ConnState.Connected)
        withContext(main) { c.stop() }
    }

    @Test
    fun anAnsweredProbeKeepsTheSocket() = runBlocking {
        serve { _, id -> """{"id":$id,"ok":{}}""" }
        val c = connect()
        val before = states.toList()
        withContext(main) { c.resume() }
        Thread.sleep(6_000)
        assertEquals(1, opened.get())
        assertEquals(before, states.toList())
        withContext(main) { c.stop() }
    }

    @Test
    fun aBrowserFrameArrivesWholeAndItsAckGoesBack() = runBlocking {
        val acks = CopyOnWriteArrayList<String>()
        val frame = byteArrayOf(0xFE.toByte(), 0, 0, 0, 2, '{'.code.toByte(), '}'.code.toByte(), 0xFF.toByte(), 0xD8.toByte())
        server.enqueue(MockResponse().withWebSocketUpgrade(object : WebSocketListener() {
            override fun onMessage(webSocket: WebSocket, text: String) {
                if ("token" in text) {
                    webSocket.send("""{"version":"test"}""")
                    // A deflated reply is binary too, but the phone never asks for one: only `0xFE` is a frame.
                    webSocket.send(byteArrayOf(0x01, 0x02).toByteString())
                    webSocket.send(frame.toByteString())
                } else if ("ack" in text) acks += text
            }
        }))
        server.start()
        val frames = CopyOnWriteArrayList<ByteArray>()
        val c = Connection("test", "http://127.0.0.1:${server.port}", "t", scope) { true }
        c.onState = { states += it }
        c.onFrame = { frames += it; c.ack(7) }
        withContext(main) { c.resume() }
        waitFor(5_000) { acks.isNotEmpty() }
        assertEquals(1, frames.size)
        assertTrue(frames[0].contentEquals(frame))
        assertEquals(listOf("""{"ack":7}"""), acks.toList())
        withContext(main) { c.stop() }
    }

    /** The vector the relay wire pins: sixty-four `a`s derive this hostname on every platform (#423). */
    @Test
    fun aTokenDerivesItsRelayHostname() {
        assertEquals("wss://96jau16ctc5cevul.relay.wainhq.com", derivedRelayUrl("a".repeat(64)))
        assertEquals(null, derivedRelayUrl("not-a-token"))
        assertTrue(migratable("wss://abc.def.opentunnel.xyz"))
        assertTrue(migratable("wss://abc.relay.wainhq.com"))
        assertTrue(!migratable("wss://192.168.1.20:7417"))
        assertTrue(!migratable("wss://box.example.ts.net"))
    }

    @Test
    fun anErrorStillAnswersAProbe() = runBlocking {
        // A server too old to know the command still heard it, so its socket is alive.
        serve { _, id -> """{"id":$id,"err":"unknown command"}""" }
        val c = connect()
        val before = states.toList()
        withContext(main) { c.retryNow() }
        Thread.sleep(6_000)
        assertEquals(1, opened.get())
        assertEquals(before, states.toList())
        withContext(main) { c.stop() }
    }
}
