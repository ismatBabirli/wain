package com.wainhq.wain.store

import com.wainhq.wain.model.ChatSetting
import com.wainhq.wain.model.NotifyState
import com.wainhq.wain.model.Toggles
import com.wainhq.wain.wire.jsonOf
import kotlinx.coroutines.launch

// The notification half of iOS's Store.swift (#224): each server's switches and chats' own
// settings, read on connect and followed on `notify_changed`, with the newest switches carried
// to every server that holds an older copy.

/** Whether `server` decides alerts itself and keeps the reader's switches. */
fun Store.alertsOn(server: String): Boolean = connection(server)?.welcome?.alerts != null

/** The newest copy of the switches any server holds; all on where none says. */
val Store.toggles: Toggles get() = Toggles.newest(notify.values.map { it.toggles })

internal suspend fun Store.readNotify(server: String) {
    val state = runCatching { NotifyState.decode(call(server, "notify_state")) }.getOrNull() ?: return
    putNotify(server, state)
    carryOver()
}

internal fun Store.putNotify(server: String, state: NotifyState) {
    if (connection(server) == null) return
    notify[server] = state
    val newest = toggles
    val at = newest.at ?: return
    for ((s, held) in notify.toMap()) if ((held.toggles.at ?: "") < at) sendToggles(s, newest)
}

private fun Store.sendToggles(server: String, toggles: Toggles) {
    scope.launch {
        runCatching { NotifyState.decode(call(server, "set_notify_toggles", jsonOf("toggles" to toggles.json()))) }
            .getOrNull()?.let { if (server in notify) notify[server] = it }
    }
}

/** Moves the switches on every server, stamped now so they win everywhere. */
fun Store.setToggles(next: Toggles, at: String = Toggles.stamp()) {
    val stamped = next.copy(at = at)
    for (server in notify.keys.toList()) {
        notify[server] = notify.getValue(server).copy(toggles = stamped)
        sendToggles(server, stamped)
    }
}

/**
 * The four switches start as the old per-kind ones left them. Once per phone, and only while no
 * device has set them yet; nothing is sent where the old ones were all on.
 */
private fun Store.carryOver() {
    if (pushPrefs.getBoolean(CARRIED, false) || notify.isEmpty()) return
    pushPrefs.edit().putBoolean(CARRIED, true).apply()
    if (toggles.at != null) return
    val carried = Toggles.carried { pushPrefs.getBoolean("notify.$it", true) }
    if (carried != Toggles()) setToggles(carried, Toggles.CARRIED_AT)
}

private const val CARRIED = "notify.carried"

/** A chat's own setting: the session's, else (given its bot) the bot's. Never one that ran out. */
fun Store.chatSetting(server: String, sessionId: String?, botId: String? = null): ChatSetting? =
    notify[server]?.setting(sessionId, botId)

/** Puts a chat back on the switches, or, for an Undo, back to what a bot's change replaced. Throws where the server refused. */
suspend fun Store.setChat(server: String, chat: String, previous: ChatSetting? = null) {
    val state = NotifyState.decode(call(server, "set_chat_notify", jsonOf("chat" to chat, "mode" to previous?.mode, "until" to previous?.until)))
    if (state != null && server in notify) notify[server] = state
}
