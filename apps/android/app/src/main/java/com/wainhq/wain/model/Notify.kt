package com.wainhq.wain.model

import com.wainhq.wain.wire.arr
import com.wainhq.wain.wire.decodeOrNull
import com.wainhq.wain.wire.jsonOf
import com.wainhq.wain.wire.parseDate
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

// What the phone holds of the server's notification rules (#224): the reader's four switches,
// one set for every device, and the chats a bot gave a setting of their own. The server decides
// every alert; this is only what Settings, the bell and the chat line draw. Notify.swift's twin.

/** The four switches. `at` is when they were last set, so the newest copy any server holds is carried to the others. */
@Serializable
data class Toggles(
    val asks: Boolean = true,
    val messages: Boolean = true,
    val ready: Boolean = true,
    val failures: Boolean = true,
    val at: String? = null,
) {
    fun json(): JsonObject = jsonOf("asks" to asks, "messages" to messages, "ready" to ready, "failures" to failures, "at" to at)

    companion object {
        /** The newest copy of the switches any server holds; all on where none says. */
        fun newest(all: Collection<Toggles>): Toggles = all.maxByOrNull { it.at ?: "" } ?: Toggles()

        /**
         * The switches as the per-kind ones from before #224 left them: one starts off only where
         * every switch it replaces was off. `on` reads an old kind's switch, on where never set.
         */
        fun carried(on: (String) -> Boolean) =
            Toggles(asks = on("permission") || on("question"), messages = on("done"), ready = on("ready"), failures = on("done"))

        /**
         * The carried switches' stamp: older than any a device makes, so a choice made anywhere wins
         * over them wherever the two meet, however late a server holding it answers.
         */
        const val CARRIED_AT = "1970-01-01T00:00:00.000Z"

        /** The server's own clock format (millis, `Z`), so stamps from every device compare as strings. */
        fun stamp(now: Instant = Instant.now()): String = STAMP.format(now)

        private val STAMP = DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'").withZone(ZoneOffset.UTC)
    }
}

/**
 * A chat with a setting of its own, which a bot set when the reader asked. `chat` is a session id,
 * or `bot:<id>` for a bot; `mode` stays a string, so one this build cannot spell costs nothing.
 */
@Serializable
data class ChatSetting(val chat: String, val mode: String, val since: String, val until: String? = null, val by: String? = null) {
    /** Not yet run out, and in a mode this build draws: a timed one the server has not dropped yet counts as gone. */
    fun live(now: Long = System.currentTimeMillis()): Boolean =
        mode in NotifyWords.names && (until?.let { parseDate(it) }?.let { it > now } ?: true)

    /** The bell's own: crossed out but for Everything. */
    val muted: Boolean get() = mode != "everything"
}

/** What `notify_state` answers and `notify_changed` carries. A chat this build cannot read is skipped, never the list. */
data class NotifyState(val toggles: Toggles = Toggles(), val chats: List<ChatSetting> = emptyList()) {
    /** A chat's own setting: the session's, else (given its bot) the bot's. Never one that ran out. */
    fun setting(sessionId: String?, botId: String? = null, now: Long = System.currentTimeMillis()): ChatSetting? {
        val live = chats.filter { it.live(now) }
        return live.firstOrNull { it.chat == sessionId } ?: botId?.let { b -> live.firstOrNull { it.chat == "bot:$b" } }
    }

    /** Whether the chat still holds what `set` made it, so its Undo still means something. */
    fun holds(set: NotifySet, now: Long = System.currentTimeMillis()): Boolean {
        val current = chats.firstOrNull { it.chat == set.chat && it.live(now) }
        return if (set.mode == null) current == null else current?.mode == set.mode && current.until == set.until
    }

    companion object {
        fun decode(e: JsonElement?): NotifyState? {
            val o = e as? JsonObject ?: return null
            return NotifyState(decodeOrNull<Toggles>(o["toggles"]) ?: Toggles(), o["chats"].arr.mapNotNull { decodeOrNull<ChatSetting>(it) })
        }
    }
}

/** The line a bot's `wain notify set` leaves where the reader asked. `mode` null is back on the switches; Undo puts `previous` back. */
data class NotifySet(val chat: String, val name: String, val mode: String?, val until: String?, val previous: ChatSetting?)

/** The desktop's `notifyWords.ts`, bar the phone boards' "Everything for". Times are the phone's own 24-hour clock. */
object NotifyWords {
    val names = mapOf("everything" to "Everything", "muted" to "Muted", "mutedCompletely" to "Muted completely")

    private val CLOCK = DateTimeFormatter.ofPattern("HH:mm")
    private val DAY = DateTimeFormatter.ofPattern("d MMM", Locale.UK)

    private fun at(iso: String, zone: ZoneId) = parseDate(iso)?.let { Instant.ofEpochMilli(it).atZone(zone) }
    fun clock(iso: String, zone: ZoneId = ZoneId.systemDefault()) = at(iso, zone)?.format(CLOCK) ?: ""
    fun day(iso: String, zone: ZoneId = ZoneId.systemDefault()) = at(iso, zone)?.format(DAY) ?: ""

    /** A chat's setting in a few words: "Muted", "Muted until 15:40". */
    fun label(s: ChatSetting, zone: ZoneId = ZoneId.systemDefault()): String {
        val name = names[s.mode] ?: s.mode
        return s.until?.let { "$name until ${clock(it, zone)}" } ?: name
    }

    /** What a long press on the bell says: the state and since when, what it lets through, who set it, and that any bot can change it. */
    fun explained(s: ChatSetting, zone: ZoneId = ZoneId.systemDefault()): Pair<String, String> {
        val title = if (s.until == null) "${names[s.mode] ?: s.mode} since ${day(s.since, zone)}" else label(s, zone)
        val what = when (s.mode) {
            "everything" -> "Every reply and every message here notifies you."
            "mutedCompletely" -> "Nothing notifies you, not even questions and approvals."
            else -> "Questions and approvals still come through."
        }
        val who = s.by?.let { " You asked $it${if (s.until == null) "" else " at ${clock(s.since, zone)}"}." } ?: ""
        return title to "$what$who Ask any bot to change it."
    }

    /** The chat line a bot's change leaves: "Muted Designer". */
    fun line(set: NotifySet, zone: ZoneId = ZoneId.systemDefault()): String {
        val mode = set.mode ?: return "Back to your settings for ${set.name}"
        val verb = mapOf("everything" to "Everything for", "muted" to "Muted", "mutedCompletely" to "Muted completely")[mode] ?: mode
        return "$verb ${set.name}${set.until?.let { " until ${clock(it, zone)}" } ?: ""}"
    }
}

/** Android's channel per switch, so the system's own settings can silence one. */
object NotifyChannels {
    val all = listOf(
        "asks" to "Questions and approvals", "messages" to "Messages to me",
        "ready" to "Ready to merge", "failures" to "Failures",
    )

    /** The channels from before #224, deleted on launch. `wain.ready` keeps its id and its name. */
    val retired = listOf("wain.done", "wain.permission", "wain.question")

    /** The switch a push falls under: its `group` where the server sent one, else read off the relay's kind. */
    fun group(group: String?, kind: String): String = group?.takeIf { g -> all.any { it.first == g } } ?: when (kind) {
        "permission", "question" -> "asks"
        "ready" -> "ready"
        else -> "messages"
    }

    fun id(group: String) = "wain.$group"
}
