package com.wainhq.wain.model

import com.wainhq.wain.wire.AgentEvent
import com.wainhq.wain.wire.CloudGitHubLost
import com.wainhq.wain.wire.ImageRef
import com.wainhq.wain.wire.LoginAnswer
import com.wainhq.wain.wire.Payload
import com.wainhq.wain.wire.RestartCut
import com.wainhq.wain.wire.SecretAnswer
import com.wainhq.wain.wire.Snapshot
import com.wainhq.wain.wire.ToolResult
import com.wainhq.wain.wire.isCut
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull

/**
 * A session's events as held: deduped by id, since a subagent restarts `seq`. Compared by
 * identity, not content: every change makes a new one, and a deep compare per redraw is a long log's cost.
 */
class Transcript(
    val events: List<AgentEvent> = emptyList(),
    val ids: Set<String> = emptySet(),
    val olderBefore: Int? = null,
) {
    fun copy(events: List<AgentEvent> = this.events, ids: Set<String> = this.ids, olderBefore: Int? = this.olderBefore) =
        Transcript(events, ids, olderBefore)

    fun plus(e: AgentEvent): Transcript = if (e.id in ids) this else copy(events = events + e, ids = ids + e.id)

    companion object {
        fun of(events: List<AgentEvent>, olderBefore: Int?): Transcript {
            val seen = LinkedHashMap<String, AgentEvent>()
            for (e in events) seen.putIfAbsent(e.id, e)
            return Transcript(seen.values.toList(), seen.keys, olderBefore)
        }
    }
}

enum class ToolState { Pending, Done, Failed }

data class ToolCall(
    val id: String,
    val name: String,
    val toolType: String,
    val input: JsonElement,
    val title: String?,
    val output: String?,
    val state: ToolState,
    val images: List<ImageRef> = emptyList(),
    /** The harness's id for the call, which a subagent's events name it by. */
    val callId: String? = null,
    /** Its input or output was cut by the server; the store reads it whole. */
    val cut: Boolean = false,
) {
    /** What the row names beside its verb — the desktop's `toolSummary`. */
    val summary: String? get() = title ?: toolSummary(name, toolType, input)
}

/** One drawn line of a turn's work. */
sealed interface Item {
    val id: String

    data class Text(override val id: String, val text: String) : Item
    data class Tool(val call: ToolCall) : Item { override val id get() = call.id }
    /** Consecutive calls to one tool, behind one row. */
    data class Group(override val id: String, val name: String, val calls: List<ToolCall>, val targets: Int, val target: String?) : Item
    /** A prompt typed into the running turn: the reader's own words, kept on screen through a collapse. */
    data class Prompt(override val id: String, val text: String, val from: String?, val images: List<ImageRef>) : Item
    data class Failure(override val id: String, val text: String) : Item
    /** A command the agent ran in a shared terminal (#270): "Running npm test in Terminal 2 · Open". */
    data class Terminal(
        override val id: String, val terminalId: String, val terminal: String, val command: String,
        val ended: Boolean, val exitCode: Int?, val stopped: Boolean, val failed: String? = null,
    ) : Item
    /**
     * Where a secret went: a closed card, or a task's ask its bot's chat on another machine draws
     * (`askedName`). Never folded behind tool calls, so it is drawn beside a stretch, not inside it.
     * A server restart's line rides here too (`restart`, #165), for the same place.
     */
    data class Secret(
        override val id: String, val answer: SecretAnswer?, val askedName: String? = null, val restart: RestartCut? = null,
        /** A closed login card (#168), or with `askedSite` a task's ask of its bot for one. */
        val login: LoginAnswer? = null, val askedSite: String? = null,
        /** A bot's change to a chat's notifications (#224), where the reader asked. */
        val notify: NotifySet? = null,
        /** A Cloud machine lost GitHub (#254): the reason, and Link GitHub where unlinking was why. */
        val cloudLost: CloudGitHubLost? = null,
        /** A Cloud task's agent signed in on its machine (#257), by harness. */
        val signedIn: String? = null,
        /** A harness notice a Wain line rides on (#420's unenforced-stance warning). */
        val notice: String? = null,
        /** A settled compaction (#515): why Wain compacted, and its counts. */
        val compacted: Payload.ContextCompacted? = null,
    ) : Item

    /** Moves whenever the row grows: a group keeps its first call's id but gains calls. */
    val newestId: String get() = if (this is Group) calls.lastOrNull()?.id ?: id else id
}

data class TurnPrompt(val text: String, val from: String?, val images: List<ImageRef>)

/** A user prompt to the `turn_completed` that closes it. */
data class Turn(
    val id: String,
    val prompt: TurnPrompt? = null,
    val work: List<Item> = emptyList(),
    val completed: Boolean = false,
    /** The red row a failed turn closes on. */
    val failure: String? = null,
    /** The turn's last message, which a collapsed turn keeps on screen. */
    val finalText: String? = null,
    /** `finalText` was the last row of `work` and is dropped from it, so it draws in the same place folded or not. */
    val finalLifted: Boolean = false,
) {
    val running: Boolean get() = !completed
    /** Rows a collapse would hide: queued prompts and secret lines stay on screen. */
    val rows: Int get() = work.count { it !is Item.Prompt && it !is Item.Secret }

    /** Stretches between queued prompts, each folding on its own so a prompt stays where it was typed. */
    val segments: List<Segment>
        get() {
            val out = mutableListOf<Segment>()
            var items = mutableListOf<Item>()
            var cards = mutableListOf<Item.Secret>()
            for (item in work) {
                when (item) {
                    is Item.Prompt -> {
                        out += Segment(items, item, cards)
                        items = mutableListOf()
                        cards = mutableListOf()
                    }
                    is Item.Secret -> cards += item
                    else -> items += item
                }
            }
            out += Segment(items, null, cards)
            return out
        }

    /** Every picture in the turn, in reading order: what the viewer pages through. */
    val gallery: List<Shot>
        get() {
            fun attached(images: List<ImageRef>) = images.map { Shot(it, "Attached", fileName(it)) }
            fun calls(calls: List<ToolCall>) = calls.flatMap { c -> c.images.map { Shot(it, toolLabel(c.name, false), c.summary) } }
            fun shown(text: String) = messageShots(text)
            val out = attached(prompt?.images.orEmpty()).toMutableList()
            for (item in work) when (item) {
                is Item.Tool -> out += calls(listOf(item.call))
                is Item.Group -> out += calls(item.calls)
                is Item.Prompt -> out += attached(item.images)
                is Item.Text -> out += shown(item.text)
                is Item.Failure, is Item.Secret, is Item.Terminal -> {}
            }
            if (finalLifted && finalText != null) out += shown(finalText)
            // One page per picture: a tap finds it by ref, so a repeat would open on the first.
            val seen = mutableSetOf<ImageRef>()
            return out.filter { seen.add(it.ref) }
        }
}

/** `cards`: the stretch's secret lines, drawn after it whether it is folded or not. */
data class Segment(val items: List<Item>, val prompt: Item.Prompt?, val cards: List<Item.Secret> = emptyList())

/** One picture in a turn's gallery, and the line naming where it came from: "Read /tmp/hero.png". */
data class Shot(val ref: ImageRef, val verb: String, val target: String?)

/** The pictures one message draws, in the order `MarkdownText` draws them: markdown image blocks, then paths it names. */
fun messageShots(text: String): List<Shot> {
    val blocks = markdownBlocks(text).mapNotNull { b ->
        (b as? MdBlock.Image)?.let { val ref = ImageRef(url = it.url); Shot(ref, "Image", it.alt.ifEmpty { fileName(ref) }) }
    }
    val named = imagePaths(text).map { val ref = ImageRef(path = it); Shot(ref, "Image", fileName(ref)) }
    return blocks + named
}

private fun fileName(ref: ImageRef): String? {
    // A `data:` URL has no name, only bytes.
    val s = ref.path ?: ref.url ?: return null
    return if (s.startsWith("data:")) null else s.split('/').lastOrNull { it.isNotEmpty() }
}

/** The pictures tools handed back in a folded stretch, drawn under its summary line so a fold never hides them. */
fun foldedImages(items: List<Item>): List<ImageRef> = items.flatMap {
    when (it) {
        is Item.Tool -> it.call.images
        is Item.Group -> it.calls.flatMap { c -> c.images }
        else -> emptyList()
    }
}

fun plural(n: Int, word: String) = "$n $word${if (n == 1) "" else "s"}"

/** "3 tool calls · 1 message", the desktop's summary line. */
fun summaryLabel(items: List<Item>): String {
    var calls = 0
    var messages = 0
    for (item in items) when (item) {
        is Item.Tool -> calls++
        is Item.Group -> calls += item.calls.size
        is Item.Text -> messages++
        else -> {}
    }
    val parts = buildList {
        if (calls > 0) add(plural(calls, "tool call"))
        if (messages > 0) add(plural(messages, "message"))
    }
    return if (parts.isEmpty()) plural(items.size, "step") else parts.joinToString(" · ")
}

/** A main-thread prompt that is not queued: where a turn opens. */
val AgentEvent.opensTurn: Boolean
    get() = (subagent == null || subagent == JsonNull) && (payload as? Payload.UserMessage)?.queued == false

/**
 * [snap] read on upward until it opens on a turn's prompt or the log's top. A server bounds each
 * read by bytes (#204), so a turn larger than one read arrives in several; landed short, its
 * header would count some of its work under no prompt. [above] reads the page ending at a byte.
 */
suspend fun toTurnStart(snap: Snapshot, above: suspend (Int) -> Snapshot): Snapshot {
    var events = snap.events
    var olderBefore = snap.olderBefore
    while (olderBefore != null && events.firstOrNull()?.opensTurn != true) {
        val older = above(olderBefore)
        // A read that moved nothing would ask forever.
        if (older.olderBefore != null && older.olderBefore >= olderBefore) break
        events = older.events + events
        olderBefore = older.olderBefore
    }
    return Snapshot(events, olderBefore)
}

/**
 * The desktop's `buildTranscript`, cut down to what the phone draws: subagents' own events are
 * skipped, a call joins its result on `callId` and is pending only while the session is busy,
 * and runs of one tool group.
 */
fun buildTurns(events: List<AgentEvent>, busy: Boolean): List<Turn> {
    val main = events.filter { it.subagent == null || it.subagent == JsonNull }
    val results = HashMap<String, ToolResult>()
    for (e in main) (e.payload as? Payload.ToolCompleted)?.let { results[it.callId] = it.result }
    // A prompt abandons every call still open before it: no result is coming.
    val abandoned = HashSet<String>()
    val open = mutableListOf<String>()
    for (e in main) when (val p = e.payload) {
        is Payload.ToolStarted -> if (results[p.callId] == null) open += p.callId
        is Payload.UserMessage -> if (!p.queued) { abandoned += open; open.clear() }
        else -> {}
    }
    val terminalEnds = main.mapNotNull { it.payload as? Payload.TerminalCommandEnded }.associateBy { it.commandId }

    val turns = mutableListOf<Turn>()
    var current: Turn? = null
    val calls = mutableListOf<ToolCall>()
    // Secret lines landing inside a run of calls, held so the run stays one group; they follow it.
    val held = mutableListOf<Item.Secret>()

    fun append(item: Item) { current = current?.let { it.copy(work = it.work + item) } }

    fun flushCalls() {
        if (calls.isEmpty()) return
        if (calls.size >= 2) {
            val names = calls.map { it.summary ?: "\u0000${it.id}" }
            val distinct = names.toSet()
            val only = if (distinct.size == 1) calls[0].summary else null
            append(Item.Group("group-${calls[0].id}", calls[0].name, calls.toList(), distinct.size, only))
        } else {
            append(Item.Tool(calls[0]))
        }
        calls.clear()
        held.forEach(::append)
        held.clear()
    }

    fun secret(item: Item.Secret) { if (calls.isEmpty()) append(item) else held += item }

    fun close() {
        flushCalls()
        var turn = current ?: return
        current = null
        // Secret lines sit outside the folds, so the turn's last row is read past them.
        val last = turn.work.lastOrNull { it !is Item.Secret }
        if (turn.failure != null && last is Item.Text && last.text.trim() == turn.failure!!.trim()) {
            // The harness says a failure twice; the red row wins.
            turn = turn.copy(work = turn.work - last)
        }
        val tail = turn.work.lastOrNull { it !is Item.Secret }
        if (turn.completed && tail is Item.Text) {
            turn = turn.copy(finalText = tail.text, finalLifted = true, work = turn.work - tail)
        } else if (turn.completed) {
            // Cut short with a call after its last message: that message still ends the fold.
            turn.work.lastOrNull { it is Item.Text }?.let { turn = turn.copy(finalText = (it as Item.Text).text) }
        }
        turns += turn
    }

    fun ensureTurn(e: AgentEvent) { if (current == null) current = Turn("head-${e.id}") }

    for (e in main) {
        when (val p = e.payload) {
            is Payload.UserMessage -> {
                val shown = stripSender(p.text, p.fromTitle, p.fromId, p.fromBot != null)
                if (p.kickoff && p.queued && current != null) {
                    // Wain's own prompt typed into a running turn — an answered secret's path — draws nothing.
                } else if (p.queued && current != null) {
                    flushCalls()
                    append(Item.Prompt(e.id, shown, p.fromTitle, p.images))
                } else if (p.kickoff && current?.let { it.prompt == null && it.work.isNotEmpty() && it.work.all { w -> w is Item.Secret } } == true) {
                    // The answered card's own prompt: the turn its line opened carries on.
                } else {
                    close()
                    // Wain's own prompt — a secret's path, a review — draws no bubble, as on the desktop.
                    current = Turn(e.id, if (p.kickoff) null else TurnPrompt(shown, p.fromTitle, p.images))
                }
            }
            is Payload.SecretAnswered -> if (p.answer.draws) {
                ensureTurn(e)
                secret(Item.Secret(e.id, p.answer))
            }
            is Payload.SecretRequested -> if (p.request.bot) {
                ensureTurn(e)
                secret(Item.Secret(e.id, null, p.request.name))
            }
            is Payload.LoginAnswered -> if (p.answer.draws) {
                ensureTurn(e)
                secret(Item.Secret(e.id, null, login = p.answer))
            }
            is Payload.LoginRequested -> if (p.request.bot) {
                ensureTurn(e)
                secret(Item.Secret(e.id, null, askedSite = p.request.site))
            }
            // Under the cut turn, never folded; or leading the resumed one, whose prompt draws nothing.
            is Payload.RestartCutLine -> if (p.cut.line() != null) {
                ensureTurn(e)
                secret(Item.Secret(e.id, null, restart = p.cut))
            }
            is Payload.NotifySetLine -> {
                ensureTurn(e)
                secret(Item.Secret(e.id, null, notify = p.set))
            }
            is Payload.CloudGitHubLostLine -> {
                ensureTurn(e)
                secret(Item.Secret(e.id, null, cloudLost = p.lost))
            }
            is Payload.AgentSignedIn -> {
                ensureTurn(e)
                secret(Item.Secret(e.id, null, signedIn = p.harness))
            }
            is Payload.Notice -> {
                ensureTurn(e)
                secret(Item.Secret(e.id, null, notice = p.text))
            }
            is Payload.ContextCompacted -> {
                ensureTurn(e)
                secret(Item.Secret(e.id, null, compacted = p))
            }
            is Payload.AssistantText -> if (p.text.isNotBlank()) {
                ensureTurn(e)
                flushCalls()
                append(Item.Text(e.id, p.text))
            }
            is Payload.ToolStarted -> {
                ensureTurn(e)
                val r = results[p.callId]
                val state = when {
                    r != null -> if (r.isError) ToolState.Failed else ToolState.Done
                    busy && p.callId !in abandoned -> ToolState.Pending
                    else -> ToolState.Done
                }
                val call = ToolCall(
                    e.id, p.name, p.toolType, p.input, p.title, r?.text, state, r?.images.orEmpty(), p.callId,
                    isCut(p.input) || r?.cut == true,
                )
                // A delegated run keeps its own row, and so does a call carrying a picture: a closed group would hide it.
                val alone = p.toolType == "subagent_spawn" || call.images.isNotEmpty()
                val last = calls.lastOrNull()
                if (last != null && (last.name != p.name || alone)) flushCalls()
                calls += call
                if (alone) flushCalls()
            }
            is Payload.Error -> {
                ensureTurn(e)
                flushCalls()
                append(Item.Failure(e.id, p.message))
            }
            is Payload.TerminalCommand -> {
                ensureTurn(e)
                flushCalls()
                val end = terminalEnds[p.commandId]
                append(Item.Terminal(e.id, p.terminalId, p.terminal, p.command, end != null, end?.exitCode, end?.stopped == true, end?.failed))
            }
            is Payload.TurnCompleted -> {
                ensureTurn(e)
                var t = current!!.copy(completed = true)
                if (p.failed) {
                    // Empty as well as absent: a harness can send a failed turn's sentence as "".
                    val said = p.finalText?.trim().orEmpty()
                    t = t.copy(failure = said.ifEmpty { "Turn failed" })
                }
                current = t
                close()
            }
            else -> {}
        }
    }
    close()
    return turns
}

/**
 * A relayed prompt opens with a line for the receiving agent; the bubble names the sender
 * instead. Rebuilt as `relay.ts` does up to the sender's id, then read to the line's end.
 */
fun stripSender(text: String, title: String?, id: String?, bot: Boolean = false): String {
    if (title == null || id == null) return text
    val who = "the Wain ${if (bot) "bot" else "session"} \"$title\" ($id)"
    for (opening in listOf("[message from $who", "[reply from $who")) {
        if (!text.startsWith(opening)) continue
        val rest = text.substring(opening.length)
        val known = listOf("]\n\n", " on ", "; ", " to your question").any { rest.startsWith(it) }
        val end = rest.indexOf("]\n\n")
        if (!known || end < 0) return text
        return rest.substring(end + 3)
    }
    return text
}
