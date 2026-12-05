package com.wainhq.wain.store

import android.content.Context
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.wire.Bot
import com.wainhq.wain.wire.LessonDiff
import com.wainhq.wain.wire.WainError
import com.wainhq.wain.wire.decodeOrNull
import com.wainhq.wain.wire.jsonOf

// A bot's own controls beside its chat (#295): Auto merge, Delete bot, a lesson's diff and its undo.

/** Lets a bot merge PRs itself, or takes that back: a permission in its agent's settings, written by its server. Throws why it could not. */
suspend fun Store.setBotAutoMerge(server: String, bot: Bot, on: Boolean) {
    call(server, "set_bot_auto_merge", jsonOf("id" to bot.id, "on" to on))
    loadBots(server)
}

/** Deletes a bot: its folder, routines and Library go, and the server settles its open chat itself. Throws why it could not. */
suspend fun Store.deleteBot(server: String, bot: Bot) {
    val via = servers.firstOrNull { it.id == server && it.cloudBot }?.via
    if (via == null) {
        call(server, "delete_bot", jsonOf("id" to bot.id))
        loadBots(server)
        return
    }
    // A bot on Cloud takes its machine with it (#258). The machine goes either way, so one asleep
    // or already deleted is no reason to stop; only the drop's failure is the reader's to see.
    runCatching { call(server, "delete_bot", jsonOf("id" to bot.id), 20_000) }
    call(via.parent, "drop_cloud_bot", jsonOf("server" to via.machine))
    loadShared(via.parent)
}

/** One lesson's file before and after its commit. Throws why it could not be read. */
suspend fun Store.learnedDiff(key: SessionKey, commit: String, path: String): LessonDiff =
    decodeOrNull<LessonDiff>(call(key.server, "bot_learned_diff", jsonOf("sessionId" to key.id, "commit" to commit, "path" to path)))
        ?: throw WainError("The change couldn't be read.")

/** Reverts one file of a lesson's commit; the server logs `learned_undone` and tells the bot. Throws why it could not. */
suspend fun Store.undoLearned(key: SessionKey, commit: String, path: String) {
    call(key.server, "bot_undo_learned", jsonOf("sessionId" to key.id, "commit" to commit, "path" to path))
}

/**
 * The Auto merge strip under a merge card is gone for good on this device once the reader turns
 * Auto merge on there, or picks Don't show again: the desktop's `wain.autoMergeHintHidden`.
 */
object AutoMergeHint {
    private fun prefs(context: Context) = context.getSharedPreferences("bots", Context.MODE_PRIVATE)
    fun hidden(context: Context) = prefs(context).getBoolean("autoMergeHintHidden", false)
    fun hide(context: Context) = prefs(context).edit().putBoolean("autoMergeHintHidden", true).apply()
}
