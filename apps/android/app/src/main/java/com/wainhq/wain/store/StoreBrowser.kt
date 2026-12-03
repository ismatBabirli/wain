package com.wainhq.wain.store

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.compose.runtime.mutableStateMapOf
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.net.Connection
import com.wainhq.wain.wire.AGENT_DOING
import com.wainhq.wain.wire.BrowserDriven
import com.wainhq.wain.wire.BrowserDriver
import com.wainhq.wain.wire.BrowserInput
import com.wainhq.wain.wire.BrowserSetup
import com.wainhq.wain.wire.FrameHeader
import com.wainhq.wain.wire.ServerBrowserList
import com.wainhq.wain.wire.WainError
import com.wainhq.wain.wire.bool
import com.wainhq.wain.wire.decodeList
import com.wainhq.wain.wire.decodeOrNull
import com.wainhq.wain.wire.get
import com.wainhq.wain.wire.int
import com.wainhq.wain.wire.jsonOf
import com.wainhq.wain.wire.long
import com.wainhq.wain.wire.parseBrowserFrame
import com.wainhq.wain.wire.str
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement

// A server session's own browser (#168), the iPhone's ServerBrowser.swift.

/** A drive's stage: CSS pixels, the screen's density, and whether the page lays out for a phone. */
data class BrowserMetrics(val width: Int, val height: Int, val scale: Double, val mobile: Boolean = true) {
    val args: Array<Pair<String, Any?>> get() = arrayOf("width" to width, "height" to height, "scale" to scale, "mobile" to mobile)

    companion object {
        /** The screen less the page's chrome: what a take starts at before the page measures its stage. */
        fun screen(m: android.util.DisplayMetrics) =
            BrowserMetrics((m.widthPixels / m.density).toInt(), (m.heightPixels / m.density).toInt() - 200, m.density.toDouble().coerceIn(1.0, 4.0))
    }
}

/** This phone's own drive of a session's browser, kept so a reconnect can take it back. */
data class BrowserDrive(val id: Long, val tab: Int, val metrics: BrowserMetrics)

/** What the agent is doing in a session's browser, from `server_browser_driven`. */
data class BrowserDoing(val tab: Int?, val sentence: String, val at: Long)

class BrowserState {
    /** Each session's tabs and driver, from `server_browser_tabs` and `live_state.browsers`. */
    val lists = mutableStateMapOf<SessionKey, ServerBrowserList>()
    val doing = mutableStateMapOf<SessionKey, BrowserDoing>()
    val mine = mutableStateMapOf<SessionKey, BrowserDrive>()
    /**
     * Servers whose sessions browse in their own Wain app right now (#210), from
     * `live_state.appBrowser` and `app_browser`. Only the app on that machine shows that browser.
     */
    val appHosted = mutableStateMapOf<String, Boolean>()
    /** Painters by `server/session/tab`, one per page on screen. */
    internal val painters = mutableMapOf<String, (FrameHeader, Bitmap) -> Unit>()

    /** Whether this phone drives the session's browser. */
    fun drivingHere(key: SessionKey): Boolean = mine[key]?.let { lists[key]?.driver?.id == it.id } ?: false

    /** The agent's sentence for `tab`, or for any tab where it names none; null while it rests. */
    fun doing(key: SessionKey, tab: Int?): String? {
        val d = doing[key] ?: return null
        if (tab != null && d.tab != null && d.tab != tab) return null
        return d.sentence
    }

    internal fun put(key: SessionKey, list: ServerBrowserList) {
        lists[key] = list
        mine[key]?.let { if (list.driver?.id != it.id) mine.remove(key) }
    }
}

internal fun Store.browserEvent(server: String, name: String, payload: JsonElement?) {
    val b = browserState
    when (name) {
        "server_browser_tabs" -> decodeOrNull<ServerBrowserList>(payload)?.let { b.put(SessionKey(server, it.sessionId), it) }
        "app_browser" -> if (payload["on"].bool == true) b.appHosted[server] = true else b.appHosted.remove(server)
        "live_state" -> {
            if (payload["appBrowser"].bool == true) b.appHosted[server] = true else b.appHosted.remove(server)
            val fresh = decodeList<ServerBrowserList>(payload["browsers"])
            val named = fresh.map { it.sessionId }.toSet()
            b.lists.keys.filter { it.server == server && it.id !in named }.forEach { b.lists.remove(it) }
            fresh.forEach { b.put(SessionKey(server, it.sessionId), it) }
            // A drive this phone held when the socket dropped is taken back, unless another device took it meanwhile.
            for ((key, own) in b.mine.toMap()) {
                if (key.server != server) continue
                val c = connection(server)
                if (b.lists[key]?.driver?.id == own.id && c != null) scope.launch { runCatching { takeBrowser(c, key, own.tab, own.metrics) } }
                else b.mine.remove(key)
            }
        }
        "server_browser_driven" -> decodeOrNull<BrowserDriven>(payload)?.let { d ->
            val key = SessionKey(server, d.sessionId)
            val held = b.doing[key]
            val sentence = d.verb?.let { AGENT_DOING[it] ?: "using this tab" } ?: held?.sentence ?: "using this tab"
            val now = System.nanoTime()
            b.doing[key] = BrowserDoing(d.tab ?: held?.tab, sentence, now)
            // A run's last verb holds its sentence a moment; a verb that never ends is capped.
            scope.launch {
                delay(if (d.verb == null) 8_000 else 60_000)
                if (b.doing[key]?.at == now) b.doing.remove(key)
            }
        }
    }
}

/**
 * Every frame off `server`'s socket: decoded off the main thread, drawn by the page watching its
 * tab, then acked, so the server sends that tab's next one only once this one is up.
 */
internal fun Store.browserFrame(server: String, bytes: ByteArray) {
    val (header, start) = parseBrowserFrame(bytes) ?: return
    val c = connection(server)
    val id = "$server/${header.sessionId}/${header.tab}"
    scope.launch {
        val paint = browserState.painters[id]
        val bitmap = if (paint == null) null else withContext(Dispatchers.Default) {
            BitmapFactory.decodeByteArray(bytes, start, bytes.size - start)
        }
        if (bitmap != null) browserState.painters[id]?.invoke(header, bitmap)
        c?.ack(header.seq)
    }
}

/** Draws a tab's frames as they come; the answer stops it. */
fun Store.onBrowserFrame(key: SessionKey, tab: Int, paint: (FrameHeader, Bitmap) -> Unit): () -> Unit {
    val id = "${key.server}/${key.id}/$tab"
    browserState.painters[id] = paint
    return { if (browserState.painters[id] === paint) browserState.painters.remove(id) }
}

suspend fun Store.watchBrowser(c: Connection, key: SessionKey, tab: Int, maxWidth: Int, maxHeight: Int, quality: Int) {
    c.call("server_browser_watch", jsonOf("sessionId" to key.id, "tab" to tab, "maxWidth" to maxWidth,
        "maxHeight" to maxHeight, "quality" to quality))
}

suspend fun Store.unwatchBrowser(c: Connection, key: SessionKey, tab: Int) {
    runCatching { c.call("server_browser_unwatch", jsonOf("sessionId" to key.id, "tab" to tab)) }
}

/** Takes the browser for this phone: the agent's next verb waits from here. */
suspend fun Store.takeBrowser(c: Connection, key: SessionKey, tab: Int, metrics: BrowserMetrics, device: String = "Android") {
    val reply = c.call("server_browser_take", jsonOf("sessionId" to key.id, "tab" to tab, "device" to device, *metrics.args))
    val id = reply.ok["driver"].long ?: throw WainError("The server did not say who drives")
    browserState.mine[key] = BrowserDrive(id, tab, metrics)
    // The list saying so is on its way; drawn as driving from the answer.
    browserState.lists[key]?.let { browserState.lists[key] = it.copy(driver = BrowserDriver(id, device, true)) }
}

/** Hands the browser back. */
suspend fun Store.doneBrowser(c: Connection, key: SessionKey) {
    c.call("server_browser_done", jsonOf("sessionId" to key.id))
    browserState.mine.remove(key)
    browserState.lists[key]?.let { browserState.lists[key] = it.copy(driver = null) }
}

suspend fun Store.resizeBrowser(c: Connection, key: SessionKey, tab: Int, metrics: BrowserMetrics) {
    browserState.mine[key]?.let { browserState.mine[key] = it.copy(tab = tab, metrics = metrics) }
    runCatching { c.call("server_browser_resize", jsonOf("sessionId" to key.id, "tab" to tab, *metrics.args)) }
}

suspend fun Store.browserInput(c: Connection, key: SessionKey, tab: Int, events: List<BrowserInput>) {
    c.call("server_browser_input", jsonOf("sessionId" to key.id, "tab" to tab, "events" to JsonArray(events.map { it.json })))
}

/** Whether the page's focused element takes text, which raises the keyboard. */
suspend fun Store.browserEditable(c: Connection, key: SessionKey, tab: Int): Boolean =
    runCatching { c.call("server_browser_selection", jsonOf("sessionId" to key.id, "tab" to tab)).ok["editable"].bool }.getOrNull() ?: false

/** Opens a site in the session's browser and answers its tab. */
suspend fun Store.openInBrowser(c: Connection, key: SessionKey, site: String): Int =
    c.call("server_browser_open", jsonOf("sessionId" to key.id, "url" to site), timeoutMs = 90_000).ok["tab"].int
        ?: throw WainError("The server opened no tab")

/**
 * Takes the browser for a login card (#168; desktop `takeForLogin`): the agent's own tab on
 * `site` first, else any tab on it, else `url` opened fresh. Answers the tab.
 */
suspend fun Store.takeForLogin(c: Connection, key: SessionKey, site: String, url: String, metrics: BrowserMetrics, device: String): Int {
    val held = browserState.lists[key]
    val onSite = held?.tabs.orEmpty().filter { siteOf(it.url) == site }
    val tab = (onSite.firstOrNull { it.id == held?.agentTab } ?: onSite.firstOrNull())?.id ?: openInBrowser(c, key, url)
    takeBrowser(c, key, tab, metrics, device)
    return tab
}

/** A page's site as a login card names it: the host without `www.`, as the server reads it. */
fun siteOf(url: String): String =
    runCatching { java.net.URI(url).host }.getOrNull().orEmpty().removePrefix("www.")

/** `back` or `reload`, the driver's own. */
suspend fun Store.navBrowser(c: Connection, key: SessionKey, tab: Int, verb: String) {
    runCatching { c.call("server_browser_nav", jsonOf("sessionId" to key.id, "tab" to tab, "verb" to verb)) }
}

suspend fun Store.answerBrowserDialog(c: Connection, key: SessionKey, tab: Int, accept: Boolean, text: String?) {
    runCatching { c.call("server_browser_dialog", jsonOf("sessionId" to key.id, "tab" to tab, "accept" to accept, "text" to text)) }
}

/** The server's browser setup state and whether it is ready; throws for a server too old to say. */
suspend fun Store.browserSetup(c: Connection): Pair<BrowserSetup?, Boolean> {
    val browser = c.call("server_browser_setup").ok["browser"]
    return BrowserSetup.of(browser) to (browser["state"].str == "ready")
}

suspend fun Store.retryBrowserSetup(c: Connection) {
    runCatching { c.call("server_browser_setup_retry") }
}
