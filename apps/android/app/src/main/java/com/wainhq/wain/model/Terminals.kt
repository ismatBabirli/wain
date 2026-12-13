package com.wainhq.wain.model

import java.time.Duration
import java.time.OffsetDateTime
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

// The built-in terminal on the phone (#271): the iPhone's Terminals.swift.

/** One of a session's terminals, as the core's `TerminalInfo` sends it. Lenient past the id, as every decode is. */
@Serializable
data class TerminalInfo(
    val id: String,
    val sessionId: String,
    val number: Int = 1,
    /** "Terminal 2", or the reader's name for it. */
    val name: String = "Terminal",
    val customName: Boolean = false,
    /** `user` or `agent`. */
    val openedBy: String = "user",
    val cwd: String = "",
    val createdAt: String = "",
    val ended: Ended? = null,
    val command: Running? = null,
    val lastCommand: String? = null,
    val lastExit: Int? = null,
    val ports: List<Int> = emptyList(),
    /** `password` or `input`: a prompt is waiting on the reader. */
    val waiting: String? = null,
    val needsYou: Boolean = false,
    val agent: Activity? = null,
    val stopPending: Boolean = false,
    val cols: Int = 120,
    val rows: Int = 32,
    val driver: Driver? = null,
    val end: Long = 0,
    /** A Cloud task's sign-in (#257): the agent's own login, shown to the reader alone and never added to a chat. */
    @SerialName("private") val isPrivate: Boolean = false,
    /** Routine agent work (#425): opened by the agent without `--visible` and never taken over here. Drawn like any other terminal today; the classification a later visibility change hides behind. Absent from an older server: shown. */
    val background: Boolean = false,
) {
    @Serializable data class Ended(val reason: String = "exit", val code: Int? = null)
    @Serializable data class Running(val text: String = "", val by: String = "user", val since: String = "")
    @Serializable data class Activity(val state: String = "running", val command: String? = null)
    @Serializable data class Driver(val client: String = "", val label: String = "")

    val isEnded: Boolean get() = ended != null
    val byAgent: Boolean get() = openedBy == "agent"

    /** A name it was given, else what runs or ran last, else "Terminal 2". */
    val title: String get() = if (customName) name else command?.text ?: lastCommand ?: name

    /** The bar's left side, by what matters most: the agent busy here, a command running, the last one failing, or nothing. */
    fun status(agentName: String, now: OffsetDateTime = OffsetDateTime.now()): TerminalStatus {
        ended?.let {
            val why = if (it.reason == "restart") "Ended when its server restarted" else "Ended"
            return TerminalStatus(TerminalStatus.Kind.Ended, it.code?.let { c -> "$why · code $c" } ?: why, lastCommand)
        }
        agent?.let {
            val verb = when (it.state) {
                "typing" -> "is typing"
                "waiting_for_user" -> "is waiting for you"
                else -> "is running"
            }
            return TerminalStatus(TerminalStatus.Kind.Agent, "$agentName $verb", it.command ?: command?.text)
        }
        command?.let { c ->
            val took = elapsed(c.since, now)
            return if (c.by == "agent") TerminalStatus(TerminalStatus.Kind.Running, "$agentName started it", took?.let { "${c.text} · $it" } ?: c.text)
            else TerminalStatus(TerminalStatus.Kind.Running, took?.let { "Running · $it" } ?: "Running", c.text)
        }
        if (lastExit != null && lastExit != 0) return TerminalStatus(TerminalStatus.Kind.Failed, "Exited · code $lastExit", lastCommand)
        return TerminalStatus(TerminalStatus.Kind.Idle, if (lastCommand == null) "Ready" else "Done", lastCommand ?: shortPath(cwd))
    }

    /** A list row's second line: who started what, how it ended, or whose shell it is. */
    fun subtitle(agentName: String, now: OffsetDateTime = OffsetDateTime.now()): String {
        if (needsYou) return "Needs you"
        if (ended != null) return status(agentName, now).title
        command?.let { c ->
            val who = if (c.by == "agent") "$agentName started it" else "Running"
            return elapsed(c.since, now)?.let { "$who · $it" } ?: who
        }
        if (lastExit != null && lastExit != 0) return "Exited · code $lastExit"
        return "${if (byAgent) agentName else "Yours"} · ${shortPath(cwd)}"
    }

    /** What TalkBack reads for a row: "npm run dev, running, port 5173".
     *  A background run that is not asking adds "read only" (#425). */
    fun spoken(agentName: String): String = buildList {
        add(title)
        when {
            needsYou -> add("needs you")
            ended != null -> add("ended")
            command != null -> add("running")
            lastExit != null && lastExit != 0 -> add("exited, code $lastExit")
        }
        ports.firstOrNull()?.let { add("port $it") }
        if (byAgent) add("opened by $agentName")
        if (background && !needsYou) add("read only")
    }.joinToString(", ")

    /** A background run row's second line (#425): its state, read only. */
    val backgroundSubtitle: String get() = when {
        needsYou -> "Needs you"
        command != null && ended == null -> "Running · read only"
        ended == null && command == null && lastExit == 0 -> "Passed"
        else -> "Finished · clears soon"
    }
}

data class TerminalStatus(val kind: Kind, val title: String, val detail: String?) {
    enum class Kind { Agent, Running, Failed, Idle, Ended }
}

/** "12 min", "2 h": how long a command has run, from its RFC 3339 start; null under a minute. */
fun elapsed(since: String, now: OffsetDateTime = OffsetDateTime.now()): String? {
    val start = runCatching { OffsetDateTime.parse(since) }.getOrNull() ?: return null
    val minutes = Duration.between(start, now).toMinutes()
    return when {
        minutes < 1 -> null
        minutes < 60 -> "$minutes min"
        else -> "${minutes / 60} h"
    }
}

/** `/home/dev/app` as `~/app`, the way a shell prompt shows it. */
fun shortPath(path: String): String {
    val parts = path.split("/")
    return if (parts.size >= 3 && parts[0].isEmpty() && parts[1] in setOf("Users", "home")) (listOf("~") + parts.drop(3)).joinToString("/") else path
}

/**
 * The Background terminals tile's words (#425): one that needs the reader first —
 * "1 needs you · sudo apt install ffmpeg" — else how many run read only, else how
 * many finished. TalkBack swaps the separator: "1 needs you, sudo apt install ffmpeg".
 */
fun backgroundSummary(list: List<TerminalInfo>, separator: String = " ·"): String {
    list.firstOrNull { it.needsYou }?.let { first ->
        return "${list.count { it.needsYou }} needs you$separator ${first.title}"
    }
    val running = list.count { it.command != null && it.ended == null }
    if (running > 0) return "$running running$separator read only"
    return "${list.size} finished$separator read only"
}

/** The reader's own terminals of a session's: shown, counted, and the only ones the terminal button counts (#425). */
fun ownTerminals(list: List<TerminalInfo>): List<TerminalInfo> = list.filter { !it.background }

/** A session's background runs (#425), hidden behind Background terminals. */
fun backgroundTerminals(list: List<TerminalInfo>): List<TerminalInfo> = list.filter { it.background }

/** What needs the reader, then what runs, then the rest by number. */
fun sortedTerminals(list: Collection<TerminalInfo>): List<TerminalInfo> =
    list.sortedWith(compareBy({ if (it.needsYou) 0 else if (it.isEnded) 3 else if (it.command != null) 1 else 2 }, { it.number }))

/**
 * Where a terminal's output stands on this phone: the offset fed up to, so a frame that repeats
 * what an attach already replayed is fed once. A gap feeds what came, as the desktop does.
 */
class OutputCursor(var fed: Long = 0) {
    fun take(at: Long, end: Long, data: String): ByteArray {
        if (end <= fed) return ByteArray(0)
        val bytes = data.toByteArray()
        val skip = (fed - at).coerceIn(0, bytes.size.toLong()).toInt()
        fed = end
        return bytes.copyOfRange(skip, bytes.size)
    }
}

// Device kind, cursor place, status, a mode, kitty key flags, window reports; then OSC and DCS answers.
// Never a key's shape: `ESC [97;5u`, kitty's Ctrl+A, must still type and take the size.
private val reply = Regex("""(?:\u001b\[[?>][\d;]*c|\u001b\[\??\d+;\d+(?:;\d+)?R|\u001b\[\d+n|\u001b\[\??[\d;]+\${'$'}y|\u001b\[\?[\d;]*u|\u001b\[\d+(?:;\d+)*t|\u001b][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001bP[^\u001b]*\u001b\\)+""")

/**
 * Whether bytes the emulator sends are its answer to a program's question (device kind, cursor place,
 * a mode, a colour) rather than a key. A watching phone must not type those into the shell.
 */
fun isTerminalReply(bytes: ByteArray): Boolean = bytes.firstOrNull() == 0x1b.toByte() && reply.matches(String(bytes, Charsets.UTF_8))

/** A paste that asks first, as the desktop does: more than one line, or a very long one. */
fun pasteNeedsAsk(text: String): Boolean = text.trim('\n', '\r').contains('\n') || text.length > 1000

/**
 * Add to chat (board 20): the draft with the selected lines quoted under it, fenced and named by their
 * terminal, as the desktop's `terminalQuote` writes them.
 */
fun addingQuote(draft: String?, name: String, text: String): String {
    val fence = if ("```" in text) "````" else "```"
    val quote = "From $name:\n$fence\n${text.trimEnd()}\n$fence\n"
    val before = draft.orEmpty().trimEnd()
    return if (before.isEmpty()) quote else "$before\n\n$quote"
}

/** The keys a phone keyboard lacks (#271, one row, F1). `key` is libvterm's for the ones it encodes. */
enum class ExtraKey(val label: String, val spoken: String) {
    Esc("esc", "Escape"), Tab("tab", "Tab"), Ctrl("ctrl", "Control"), Alt("alt", "Alt"),
    Left("←", "Left arrow"), Up("↑", "Up arrow"), Down("↓", "Down arrow"), Right("→", "Right arrow"),
    Pipe("|", "Vertical bar"), Tilde("~", "Tilde"), Slash("/", "Slash"), Dash("-", "Dash"),
    Paste("paste", "Paste"), ShiftTab("⇧tab", "Shift Tab");

    val isModifier: Boolean get() = this == Ctrl || this == Alt
    val repeats: Boolean get() = this in setOf(Left, Up, Down, Right)
    /** The character it types, for the four that are one. */
    val char: Char? get() = when (this) { Pipe -> '|'; Tilde -> '~'; Slash -> '/'; Dash -> '-'; else -> null }
    val id: String get() = name.replaceFirstChar { it.lowercase() }

    companion object {
        /** The board's ten, then three past the edge; Shift+Tab waits in Settings (decision 4). */
        val defaults = listOf(Esc, Tab, Ctrl, Alt, Left, Up, Down, Right, Pipe, Tilde, Slash, Dash, Paste)

        fun parse(saved: String): List<ExtraKey> =
            if (saved.isEmpty()) defaults else saved.split(",").mapNotNull { s -> entries.firstOrNull { it.id == s } }.distinct()

        fun save(keys: List<ExtraKey>): String = keys.joinToString(",") { it.id }
    }
}

/** The core's place in the output a screen annotates: a line the agent typed, a Stop, a command's exit. */
@Serializable
data class TerminalMark(val seq: Long = 0, val at: Long = 0, val kind: String = "agent", val command: String? = null, val code: Int? = null)
