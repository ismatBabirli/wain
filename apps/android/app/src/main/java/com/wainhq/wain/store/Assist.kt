package com.wainhq.wain.store

import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.wire.FileMatch
import com.wainhq.wain.wire.Queued
import com.wainhq.wain.wire.SlashCommand
import com.wainhq.wain.wire.decodeList
import com.wainhq.wain.wire.decodeOrNull
import com.wainhq.wain.wire.jsonOf
import kotlinx.coroutines.launch
import java.util.concurrent.ConcurrentHashMap

/**
 * Takes back the newest prompt still queued for a running turn and puts its text in the
 * composer, after whatever is typed there: the desktop's Esc. Null back means the flush won, or
 * the queue died with its child, so the bubble drawn is one the server no longer holds.
 * Runs on the store's scope: the server drops the prompt either way, so a screen closed
 * mid-call must not take its words with it.
 */
fun Store.cancelQueued(key: SessionKey, done: () -> Unit = {}) {
    scope.launch {
        try {
            val cancelled = decodeOrNull<Queued>(call(key.server, "cancel_queued", jsonOf("sessionId" to key.id)))
            if (cancelled == null) {
                queued.remove(key)
            } else {
                queued[key] = queued[key].orEmpty().filter { it.id != cancelled.id }
                updateQueuedCloudReply(key, cancelled.id)
                resolveCloudReplyFailure(key, cancelled.id)
                val before = drafts[key].orEmpty()
                drafts[key] = if (before.isBlank()) cancelled.text else "$before\n${cancelled.text}"
            }
        } catch (e: Exception) {
            lastError = e.message
        }
        done()
    }
}

/**
 * The auto-continue's Cancel, and turning it back on. Drawn at once; the server's
 * `session_changed` confirms it, and a failure puts the switch back.
 */
fun Store.setAutoContinue(key: SessionKey, on: Boolean) {
    val was = items[key] ?: return
    setItem(key, was.copy(continueOff = !on))
    scope.launch {
        runCatching { call(key.server, "set_auto_continue", jsonOf("sessionId" to key.id, "on" to on)) }.onFailure {
            lastError = it.message
            items[key]?.let { now -> setItem(key, now.copy(continueOff = was.continueOff)) }
        }
    }
}

/** Kept across screens by server, agent and folder: the server's probe spawns a CLI and takes a second or more. */
private val commandCache = ConcurrentHashMap<String, List<SlashCommand>>()

private fun commandKey(server: String, cwd: String, harness: String) = "$server\u0000$harness\u0000$cwd"

/** Answered at once where already read, so the picker opens full on a revisit. */
fun cachedSlashCommands(server: String, cwd: String, harness: String): List<SlashCommand>? = commandCache[commandKey(server, cwd, harness)]

/**
 * The slash commands `harness` offers in `cwd`, or null where the server couldn't say: an
 * unreachable CLI is not one with no commands, so the picker stays shut rather than saying none.
 */
suspend fun Store.slashCommands(server: String, cwd: String, harness: String): List<SlashCommand>? {
    val k = commandKey(server, cwd, harness)
    commandCache[k]?.let { return it }
    return runCatching { decodeList<SlashCommand>(call(server, "list_slash_commands", jsonOf("cwd" to cwd, "harness" to harness))) }
        .getOrNull()?.also { commandCache[k] = it }
}

/** Starts the server indexing `cwd`, so the first `@` doesn't wait on the walk. */
fun Store.warmFileIndex(server: String, cwd: String) {
    scope.launch { runCatching { call(server, "warm_file_index", jsonOf("cwd" to cwd)) } }
}

/** Files matching `query` in `cwd`, best first, as many as a phone shows before another letter helps more. */
suspend fun Store.searchFiles(server: String, cwd: String, query: String, limit: Int = 25): List<FileMatch>? =
    runCatching { decodeList<FileMatch>(call(server, "search_files", jsonOf("cwd" to cwd, "query" to query, "limit" to limit))) }.getOrNull()
