package com.wainhq.wain.store

import android.content.SharedPreferences
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.wainhq.wain.model.OutputCursor
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.model.TerminalInfo
import com.wainhq.wain.model.TerminalMark
import com.wainhq.wain.model.sortedTerminals
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.net.Connection
import com.wainhq.wain.wire.WainError
import com.wainhq.wain.wire.arr
import com.wainhq.wain.wire.decodeList
import com.wainhq.wain.wire.decodeOrNull
import com.wainhq.wain.wire.get
import com.wainhq.wain.wire.jsonOf
import com.wainhq.wain.wire.long
import com.wainhq.wain.wire.str
import com.wainhq.wain.wire.wireJson
import java.util.UUID
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement

// The built-in terminal on the phone (#271), over the core's `terminal_*` wire: the iPhone's TerminalHub.

/** What a terminal on screen is fed: the whole scrollback once on attach, then output as it comes. */
interface TerminalFeed {
    /** Starts over: an attach replays the ring from its start. */
    fun reset()
    fun feed(bytes: ByteArray)
    fun mark(mark: TerminalMark)
    /** The terminal closed for good on its server. */
    fun removed()
}

class TerminalState(private val prefs: SharedPreferences) {
    /** By server, then id: `live_state.terminals`, kept by `terminal_changed` and `terminal_removed`. */
    val infos = mutableStateMapOf<String, Map<String, TerminalInfo>>()

    internal class Attached(val feed: TerminalFeed, var cols: Int, var rows: Int) {
        var cursor = OutputCursor()
        /** An attach is in flight: output before its reply is the old attachment's. */
        var pending = true
    }
    internal val attached = mutableMapOf<String, Attached>()

    /**
     * The terminal on screen. Held here and drawn by App over the whole window, since a turned
     * phone composes the chat elsewhere (beside the tabs) and the chat's own state would not follow.
     */
    var shown by mutableStateOf<Pair<SessionKey, String>?>(null)
    /** Needs-you terminals opened on their own once (board 24): closing one keeps it closed. */
    val raised = mutableSetOf<String>()

    /** This phone, as the server tells devices apart: one id, kept. */
    val client: String = prefs.getString("client", null) ?: UUID.randomUUID().toString().also { prefs.edit().putString("client", it).apply() }

    /** Settings → Terminal, this phone's alone. Text size 0 follows the phone's. */
    var fontSize by mutableStateOf(prefs.getFloat("fontSize", 0f))
        private set
    var cursor by mutableStateOf(prefs.getString("cursor", "block") ?: "block")
        private set
    var blink by mutableStateOf(prefs.getBoolean("blink", false))
        private set
    var keys by mutableStateOf(prefs.getString("keys", "") ?: "")
        private set

    fun saveFont(size: Float) { fontSize = size; prefs.edit().putFloat("fontSize", size).apply() }
    fun saveCursor(style: String) { cursor = style; prefs.edit().putString("cursor", style).apply() }
    fun saveBlink(on: Boolean) { blink = on; prefs.edit().putBoolean("blink", on).apply() }
    fun saveKeys(saved: String) { keys = saved; prefs.edit().putString("keys", saved).apply() }

    fun list(key: SessionKey): List<TerminalInfo> = sortedTerminals(infos[key.server].orEmpty().values.filter { it.sessionId == key.id })

    fun info(server: String, id: String): TerminalInfo? = infos[server]?.get(id)

    internal fun put(server: String, t: TerminalInfo) { infos[server] = infos[server].orEmpty() + (t.id to t) }

    companion object {
        const val BASE_SIZE = 13f
        val RANGE = 7f..40f
        /** What the desktop's strip says while this phone sets the size: "Typing on Pixel 9". */
        val label: String get() = android.os.Build.MODEL?.takeIf { it.isNotBlank() } ?: "Android"
    }
}

internal fun Store.terminalEvent(server: String, name: String, payload: JsonElement?) {
    val t = terminals
    when (name) {
        "live_state" -> {
            val list = payload["terminals"] ?: return
            t.infos[server] = decodeList<TerminalInfo>(list).associateBy { it.id }
            // Every connect opens with this: what was on screen attaches again and catches up.
            for ((k, a) in t.attached.toMap()) {
                if (!k.startsWith("$server/")) continue
                val id = k.removePrefix("$server/")
                if (t.info(server, id) == null) { t.attached.remove(k); a.feed.removed() }
                else connection(server)?.let { c -> scope.launch { reattach(c, server, id) } }
            }
        }
        "terminal_changed" -> decodeOrNull<TerminalInfo>(payload)?.let { t.put(server, it) }
        "terminal_removed" -> payload["id"].str?.let { id ->
            t.infos[server] = t.infos[server].orEmpty() - id
            t.attached.remove("$server/$id")?.feed?.removed()
        }
        "terminal_output" -> {
            val id = payload["id"].str ?: return
            val a = t.attached["$server/$id"]?.takeUnless { it.pending } ?: return
            val bytes = a.cursor.take(payload["at"].long ?: return, payload["end"].long ?: return, payload["data"].str ?: return)
            if (bytes.isNotEmpty()) a.feed.feed(bytes)
        }
        "terminal_mark" -> {
            val a = t.attached["$server/${payload["id"].str}"]?.takeUnless { it.pending } ?: return
            decodeOrNull<TerminalMark>(payload["mark"])?.let(a.feed::mark)
        }
        // Left behind the ring: attach again, which replays what is left.
        "terminal_reset" -> payload["id"].str?.let { id -> connection(server)?.let { c -> scope.launch { reattach(c, server, id) } } }
    }
}

/** Puts `feed` on terminal `id` and replays its scrollback. `show` gives it this phone's size: the reader opened it here. */
suspend fun Store.attachTerminal(server: String, id: String, feed: TerminalFeed, cols: Int, rows: Int, show: Boolean) {
    val c = connection(server) ?: throw WainError("Not connected")
    terminals.attached["$server/$id"] = TerminalState.Attached(feed, cols, rows)
    runAttach(c, server, id, show)
}

private suspend fun Store.reattach(c: Connection, server: String, id: String) {
    val a = terminals.attached["$server/$id"] ?: return
    a.pending = true
    runCatching { runAttach(c, server, id, show = false) }
}

private suspend fun Store.runAttach(c: Connection, server: String, id: String, show: Boolean) {
    val k = "$server/$id"
    val a = terminals.attached[k] ?: return
    val reply = try {
        c.call("terminal_attach", jsonOf("id" to id, "cols" to a.cols, "rows" to a.rows, "show" to show,
            "client" to terminals.client, "label" to TerminalState.label)).ok
    } catch (e: Exception) {
        a.pending = false
        throw e
    }
    if (terminals.attached[k] !== a) return
    decodeOrNull<TerminalInfo>(reply["info"])?.let { terminals.put(server, it) }
    a.feed.reset()
    a.cursor = OutputCursor(reply["start"].long ?: 0)
    for (item in reply["items"].arr) {
        val mark = item["mark"]
        if (mark != null) { decodeOrNull<TerminalMark>(mark)?.let(a.feed::mark); continue }
        val bytes = a.cursor.take(item["at"].long ?: continue, item["end"].long ?: continue, item["data"].str ?: continue)
        if (bytes.isNotEmpty()) a.feed.feed(bytes)
    }
    a.pending = false
}

fun Store.detachTerminal(server: String, id: String, feed: TerminalFeed) {
    val k = "$server/$id"
    if (terminals.attached[k]?.feed !== feed) return
    terminals.attached.remove(k)
    connection(server)?.send("terminal_detach", jsonOf("id" to id))
}

/** The reader's keys, sent in the order typed; nothing while the link is down. */
fun Store.terminalInput(server: String, id: String, bytes: ByteArray): Boolean {
    if (serverState[server] != ConnState.Connected) return false
    val c = connection(server) ?: return false
    c.send("terminal_input", jsonOf("id" to id, "data" to String(bytes, Charsets.UTF_8)))
    return true
}

/** The server keeps it for when this phone drives, and applies it only while it does. */
fun Store.resizeTerminal(server: String, id: String, cols: Int, rows: Int) {
    terminals.attached["$server/$id"]?.let { it.cols = cols; it.rows = rows }
    connection(server)?.send("terminal_resize", jsonOf("id" to id, "cols" to cols, "rows" to rows, "claim" to false))
}

suspend fun Store.openTerminal(key: SessionKey, cols: Int, rows: Int): TerminalInfo {
    val c = connection(key.server) ?: throw WainError("Not connected")
    val reply = c.call("terminal_open", jsonOf("sessionId" to key.id, "cols" to cols, "rows" to rows)).ok
    val t = wireJson.decodeFromJsonElement(TerminalInfo.serializer(), reply)
    terminals.put(key.server, t)
    return t
}

/** Ctrl-C, and on a second press a kill of what the command was made of. */
suspend fun Store.stopTerminal(server: String, id: String) {
    (connection(server) ?: throw WainError("Not connected")).call("terminal_stop", jsonOf("id" to id))
}

/**
 * Take over a background run (#425): the reader's explicit move to their own
 * terminals, which the agent then won't close. Flipped at once here; the
 * server's `terminal_changed` says the same.
 */
suspend fun Store.takeoverTerminal(server: String, id: String) {
    val c = connection(server) ?: throw WainError("Not connected")
    val wasBackground = terminals.info(server, id)?.background == true
    terminals.info(server, id)?.takeIf { it.background }?.let { terminals.put(server, it.copy(background = false)) }
    try {
        c.call("terminal_takeover", jsonOf("id" to id))
    } catch (e: Exception) {
        // Rolled back: a failed Take over must not leave the run shown as
        // the reader's and swept as idle.
        if (wasBackground) terminals.info(server, id)?.let { terminals.put(server, it.copy(background = true)) }
        throw e
    }
}

/** Ends it for every device; one already ended closes for good. */
suspend fun Store.endTerminal(server: String, id: String) {
    (connection(server) ?: throw WainError("Not connected")).call("terminal_end", jsonOf("id" to id))
}
