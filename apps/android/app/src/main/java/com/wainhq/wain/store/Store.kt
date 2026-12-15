package com.wainhq.wain.store

import android.content.Context
import android.content.SharedPreferences
import com.wainhq.wain.model.NotifyState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.wainhq.wain.model.Entry
import com.wainhq.wain.model.HeldAnswers
import com.wainhq.wain.model.GroupInfo
import com.wainhq.wain.model.Picks
import com.wainhq.wain.model.ProjectRun
import com.wainhq.wain.model.ProjectKey
import com.wainhq.wain.model.Run
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.model.Stage
import com.wainhq.wain.model.Transcript
import com.wainhq.wain.model.pickMark
import com.wainhq.wain.model.projectRuns
import com.wainhq.wain.model.sessionBranch
import com.wainhq.wain.model.stageRuns
import com.wainhq.wain.model.toTurnStart
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.net.Connection
import com.wainhq.wain.net.Network
import com.wainhq.wain.net.connectionFailure
import com.wainhq.wain.net.socketUrl
import com.wainhq.wain.wire.CodexApprovalOptions
import com.wainhq.wain.wire.bool
import com.wainhq.wain.wire.str
import com.wainhq.wain.wire.AgentEvent
import com.wainhq.wain.wire.UsageReading
import com.wainhq.wain.wire.BackgroundTask
import com.wainhq.wain.wire.Bot
import com.wainhq.wain.wire.DeletedEvent
import com.wainhq.wain.wire.DismissedPr
import com.wainhq.wain.wire.HeldFlag
import com.wainhq.wain.wire.overlayingHeld
import com.wainhq.wain.wire.WainError
import com.wainhq.wain.wire.Payload
import com.wainhq.wain.wire.PrMark
import com.wainhq.wain.wire.Project
import com.wainhq.wain.wire.QueueChanged
import com.wainhq.wain.wire.Queued
import com.wainhq.wain.wire.ServingEvent
import com.wainhq.wain.wire.SessionItem
import com.wainhq.wain.wire.Sharing
import com.wainhq.wain.wire.Snapshot
import com.wainhq.wain.wire.StatusEvent
import com.wainhq.wain.wire.TitleEvent
import com.wainhq.wain.wire.decodeList
import com.wainhq.wain.wire.decodeOrNull
import com.wainhq.wain.wire.get
import com.wainhq.wain.wire.jsonOf
import com.wainhq.wain.wire.sentFrom
import com.wainhq.wain.wire.wireJson
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.Transient
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.io.File
import java.time.Instant
import java.net.URLEncoder
import java.security.MessageDigest
import java.util.UUID

@Serializable
data class Server(
    val id: String,
    val name: String,
    val url: String,
    /** The phone's own switch: off, it neither connects nor shows the server's tasks. Never sent. */
    val on: Boolean = true,
    /** A machine reached through a paired server that shares its list (#847). Never saved. */
    @Transient val via: Via? = null,
    /** The Wain Cloud machine this relayed server is, by its `cloud_machines` id (#256). Never saved. */
    @Transient val cloud: String? = null,
    /** That machine is a bot's own (#258), not a task's. Never saved. */
    @Transient val cloudBot: Boolean = false,
)

/** A relayed server's way in: the paired server it goes through, whose token it uses, and its id there. */
data class Via(val parent: String, val machine: String) {
    val key: String get() = "$parent/$machine"
}

/** A relayed machine's id, the same on every launch so its transcripts survive a reconnect. */
internal fun relayedId(parent: String, machine: String): String {
    val d = MessageDigest.getInstance("SHA-256").digest("$parent/$machine".toByteArray())
    val msb = d.take(8).fold(0L) { a, b -> (a shl 8) or (b.toLong() and 0xff) }
    val lsb = d.drop(8).take(8).fold(0L) { a, b -> (a shl 8) or (b.toLong() and 0xff) }
    return UUID(msb, lsb).toString().uppercase()
}

/**
 * What a server's welcome names it by, from the token the phone holds for it: `server_id` in
 * serve.rs and `serverId` in Store.swift, which must hash it the same way.
 */
fun serverId(token: String): String =
    MessageDigest.getInstance("SHA-256").digest("wain-server\u0000$token".toByteArray()).take(8).joinToString("") { "%02x".format(it) }

/**
 * The paired server a shared machine is held back for (#1404): one paired directly, holding the
 * token the copy's welcome hashes, and not failing. One switched off still counts, so its copy
 * through another server stays away too; a server down but on lets its copy back.
 */
internal fun twinOf(via: Via, identity: String?, servers: List<Server>, unreachable: Set<String>, directId: (String) -> String?): String? {
    if (identity == null) return null
    return servers.firstOrNull {
        it.via == null && it.id != via.parent && (!it.on || it.id !in unreachable) && directId(it.id) == identity
    }?.id
}

/** Whether a server's share list draws rows: an off server's is kept for when it comes back, and draws nothing meanwhile. */
internal fun drawsShares(parent: Server): Boolean = parent.via == null && parent.on

/** Every machine shared by a server that draws its shares: an off server's kept list offers no copy to come back. */
internal fun drawnShares(shared: Map<String, List<Sharing.Machine>>, servers: List<Server>): List<Via> =
    shared.filterKeys { p -> servers.any { it.id == p && drawsShares(it) } }.flatMap { (p, ms) -> ms.map { Via(p, it.id) } }

/** One address however it was typed: `http`, a missing scheme, case or a trailing slash. */
private fun address(url: String) = (socketUrl(url) ?: url).lowercase().trim('/')

/** One folder however it was written: a bot's path and its chat's cwd differ by a trailing slash at most. */
fun samePath(a: String, b: String) = a.trim('/') == b.trim('/')

/** Where a compact-first send stands (#515), drawn in the dock and announced once per transition. */
enum class CompactPhase(val text: String, val announcement: String) {
    Compacting("Compacting before sending…", "Compacting before sending."),
    Sending("Sending…", "Compaction complete. Sending message."),
    Failed("Couldn’t compact. Sending with full context…", "Couldn’t compact. Sending with full context."),
}

/**
 * One in-flight send being watched for a compact-first. `kickoffAt` is when Wain's own
 * `/compact` prompt landed; pi closes a synthetic turn the instant its compaction starts,
 * so a `turnCompleted` inside the grace is that close, not a failure — the desktop's
 * `compactPhaseStep`, in Kotlin.
 */
data class CompactSend(val phase: CompactPhase? = null, val kickoffAtMs: Long? = null) {
    companion object {
        fun step(cur: CompactSend, payload: Payload, nowMs: Long): Pair<CompactSend?, CompactPhase?> = when (payload) {
            is Payload.UserMessage -> if (payload.kickoff) {
                if (cur.phase == null && payload.text.trim() == "/compact") {
                    CompactSend(CompactPhase.Compacting, nowMs) to CompactPhase.Compacting
                } else {
                    cur to null
                }
            } else {
                // The reader's own message landed: still compacting here means
                // the failure is only knowable now.
                null to if (cur.phase == CompactPhase.Compacting) CompactPhase.Failed else null
            }
            is Payload.ContextCompacted -> when (cur.phase) {
                // A failed compaction (#532) proceeds full, not compacted.
                CompactPhase.Compacting -> if (payload.error != null) {
                    CompactSend(CompactPhase.Failed, cur.kickoffAtMs) to CompactPhase.Failed
                } else {
                    CompactSend(CompactPhase.Sending, cur.kickoffAtMs) to CompactPhase.Sending
                }
                CompactPhase.Failed -> if (payload.error != null) {
                    cur to null
                } else {
                    CompactSend(CompactPhase.Sending, cur.kickoffAtMs) to null
                }
                else -> cur to null
            }
            is Payload.TurnCompleted -> {
                val at = cur.kickoffAtMs
                if (cur.phase == CompactPhase.Compacting && at != null && nowMs - at >= 2_000) {
                    CompactSend(CompactPhase.Failed, at) to CompactPhase.Failed
                } else {
                    cur to null
                }
            }
            else -> cur to null
        }
    }
}

/**
 * Every server's sessions, merged, and what the phone holds about each: the iOS app's
 * `Store`, ported. Everything here is touched on the main thread.
 */
class Store(private val context: Context) {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    val serverUpdates = ServerUpdates(this)
    private val prefs = context.getSharedPreferences("store", Context.MODE_PRIVATE)
    private val secrets = Secrets(context)
    private val cache = Cache(File(context.cacheDir, "wain"))

    var servers by mutableStateOf(listOf<Server>())
        private set
    val serverState = mutableStateMapOf<String, ConnState>()
    var items by mutableStateOf(mapOf<SessionKey, SessionItem>())
        private set
    /** Set asides and Archives queued on each server for sessions whose own server is down. */
    private val heldFlags = mutableMapOf<String, List<HeldFlag>>()
    private val allHeld: List<HeldFlag> get() = heldFlags.values.flatten()
    val transcripts = mutableStateMapOf<SessionKey, Transcript>()
    val asks = mutableStateMapOf<SessionKey, List<AgentEvent>>()
    val queued = mutableStateMapOf<SessionKey, List<Queued>>()
    /** Counts the phone's own sends per session: a send brings its chat back to the bottom. */
    val sends = mutableStateMapOf<SessionKey, Int>()
    /** Compact-first phases (#515) per session, drawn in the dock while a cold send compacts first. */
    val compactPhases = mutableStateMapOf<SessionKey, CompactPhase>()
    /** Sends being watched for a compact-first, marked before `send_msg` and walked by `apply`. */
    private val compactSends = mutableMapOf<SessionKey, CompactSend>()
    /** The latest compact-first announcement, keyed by a counter so a repeat still speaks. */
    var compactAnnouncement by mutableStateOf<Pair<Int, String>?>(null)
        private set
    private var compactAnnouncementId = 0
    /** Counts `session_changed` per session, so a send can tell whether the server already spoke for it. */
    private val announced = mutableMapOf<SessionKey, Int>()
    internal val declaredBotSpaces = mutableStateMapOf<String, List<String>>()
    var projects by mutableStateOf(mapOf<String, List<Project>>())
        private set
    /** Each repo's PR marks by branch, as `pr_marks` last answered. */
    val marks = mutableStateMapOf<ProjectKey, Map<String, PrMark>>()
    /** Each session's unsent reply, kept across leaving the screen. */
    val drafts = mutableStateMapOf<SessionKey, String>()
    private val cloudReplyFailures = mutableStateMapOf<SessionKey, List<CloudReply>>()
    private val cloudReplyConfirmations = mutableStateMapOf<SessionKey, CloudReply>()

    private fun replyKey(key: SessionKey) = "cloud.reply.${key.server}.${key.id}"

    /** An interrupted attempt can reconcile after restart with its original identity. */
    fun restoreCloudReply(key: SessionKey) {
        if (key !in cloudReplyFailures) cloudReplyFailures[key] = cloudReplyList(key, "failed")
        if (cloud.replies[key] != null) return
        val reply = savedCloudReply(key) ?: return
        val phase = when {
            reply.phase == CloudReplyPhase.Waking || reply.phase == CloudReplyPhase.WakeFailed -> CloudReplyPhase.WakeFailed
            reply.attempted == false -> CloudReplyPhase.SendFailed
            else -> CloudReplyPhase.Unconfirmed
        }
        if (queuedCloudReplies(key).any { it.id == reply.id } ||
            recordCloudReplyFailure(key, reply.copy(phase = phase))) saveCloudReply(key, null)
    }

    fun cloudRecoveryReply(key: SessionKey): CloudReply? = cloudRecoveryReplies(key).singleOrNull()
        ?.takeIf { !it.detached && it.phase != CloudReplyPhase.Unconfirmed }

    fun cloudRecoveryReplies(key: SessionKey): List<CloudReply> {
        val queued = queuedCloudReplies(key).associateBy { it.id }
        return cloudReplyFailures[key].orEmpty().mapNotNull { reply ->
            val held = queued[reply.id] ?: return@mapNotNull reply
            if (held.detached) reply.copy(phase = CloudReplyPhase.Unconfirmed, detached = true) else null
        }.sortedWith { a, b ->
            val time = (a.createdAt ?: Long.MIN_VALUE).compareTo(b.createdAt ?: Long.MIN_VALUE)
            if (time == 0 && a.createdAt != null && b.createdAt != null) a.id.compareTo(b.id) else time
        }
    }

    fun cloudReplyConfirmation(key: SessionKey) = cloudReplyConfirmations[key]

    private fun savedCloudReply(key: SessionKey): CloudReply? {
        val saved = prefs.getString(replyKey(key), null) ?: return null
        return runCatching { wireJson.decodeFromString(CloudReply.serializer(), saved) }.getOrNull()
    }

    private fun clearInterruptedCloudReply(key: SessionKey, id: String): Boolean {
        val active = cloud.replies[key]
        val stale = if (active != null) {
            active.id == id && (active.phase == CloudReplyPhase.WakeFailed ||
                active.phase == CloudReplyPhase.SendFailed || active.phase == CloudReplyPhase.Unconfirmed)
        } else {
            savedCloudReply(key)?.id == id
        }
        return !stale || saveCloudReply(key, null)
    }

    fun saveCloudReply(key: SessionKey, reply: CloudReply?): Boolean {
        val edit = prefs.edit()
        if (reply == null || reply.phase == CloudReplyPhase.Sent) edit.remove(replyKey(key))
        else edit.putString(replyKey(key), wireJson.encodeToString(CloudReply.serializer(), reply))
        val saved = edit.commit()
        if (reply == null) cloud.replies.remove(key) else cloud.replies[key] = reply
        return saved
    }

    private val cloudReplySerializer = ListSerializer(CloudReply.serializer())

    private fun cloudReplyList(key: SessionKey, suffix: String): List<CloudReply> {
        val data = prefs.getString("${replyKey(key)}.$suffix", null) ?: return emptyList()
        return runCatching { wireJson.decodeFromString(cloudReplySerializer, data) }.getOrDefault(emptyList())
    }

    fun queuedCloudReplies(key: SessionKey) = cloudReplyList(key, "queued")

    fun updateQueuedCloudReply(key: SessionKey, id: String, reply: CloudReply? = null): Boolean {
        val replies = queuedCloudReplies(key).filterNot { it.id == id } + listOfNotNull(reply)
        return saveCloudReplyList(key, "queued", replies)
    }

    private fun saveCloudReplyList(key: SessionKey, suffix: String, replies: List<CloudReply>): Boolean {
        val name = "${replyKey(key)}.$suffix"
        val edit = prefs.edit()
        if (replies.isEmpty()) edit.remove(name) else edit.putString(name, wireJson.encodeToString(cloudReplySerializer, replies))
        return edit.commit()
    }

    fun recordCloudReplyFailure(key: SessionKey, reply: CloudReply): Boolean {
        val failures = (cloudReplyFailures[key] ?: cloudReplyList(key, "failed")).toMutableList()
        if (failures.isEmpty()) cloudReplyConfirmations.remove(key)
        val position = failures.indexOfFirst { it.id == reply.id }
        if (position == -1) failures.add(reply) else failures[position] = reply
        val detached = failures.map { if (failures.size > 1 || it.phase == CloudReplyPhase.Unconfirmed) it.copy(detached = true) else it }
        if (!saveCloudReplyList(key, "failed", detached)) return false
        cloudReplyFailures[key] = detached
        return true
    }

    fun resolveCloudReplyFailure(key: SessionKey, id: String): Boolean {
        val failures = (cloudReplyFailures[key] ?: cloudReplyList(key, "failed")).filterNot { it.id == id }
        if (!saveCloudReplyList(key, "failed", failures)) return false
        cloudReplyFailures[key] = failures
        return true
    }

    fun confirmCloudReplyFailure(key: SessionKey, id: String, fallback: CloudReply? = null): Boolean {
        val saved = (cloudReplyFailures[key] ?: cloudReplyList(key, "failed")).find { it.id == id } ?: fallback
        if (!resolveCloudReplyFailure(key, id) || !clearInterruptedCloudReply(key, id)) return false
        if (saved != null) cloudReplyConfirmations[key] = saved
        return true
    }

    private suspend fun cloudRecoveryStatus(key: SessionKey, id: String): CloudRecoveryStatus {
        return when (call(key.server, "cloud_task_recovery_status", jsonOf("sessionId" to key.id, "messageId" to id), timeoutMs = 8_000)) {
            JsonPrimitive("sent") -> CloudRecoveryStatus.Sent
            JsonPrimitive("queued") -> CloudRecoveryStatus.Queued
            JsonPrimitive("retryable") -> CloudRecoveryStatus.Retryable
            JsonPrimitive("unconfirmed") -> CloudRecoveryStatus.Unconfirmed
            else -> throw WainError("Couldn’t check delivery. Try again.")
        }
    }

    /** Checks one original ID without admitting a send or waking the machine. */
    suspend fun checkCloudReply(key: SessionKey, id: String): CloudRecoveryStatus {
        val status = cloudRecoveryStatus(key, id)
        val reply = cloudRecoveryReplies(key).find { it.id == id } ?: return status
        if (status == CloudRecoveryStatus.Sent) {
            check(confirmCloudReplyFailure(key, id)) { "Couldn’t check delivery. Try again." }
            if (queuedCloudReplies(key).any { it.id == id }) updateQueuedCloudReply(key, id)
        } else if (status == CloudRecoveryStatus.Retryable && reply.phase == CloudReplyPhase.Unconfirmed) {
            check(recordCloudReplyFailure(key, reply.copy(phase = CloudReplyPhase.SendFailed, attempted = true))) {
                "Couldn’t check delivery. Try again."
            }
        }
        return status
    }

    /** An emptied queue can mean a failed handoff. Retire each draft only on its own receipt. */
    suspend fun reconcileCloudReplies(key: SessionKey) {
        for (reply in queuedCloudReplies(key)) {
            val receipt = try {
                call(key.server, "cloud_task_message_status", jsonOf("sessionId" to key.id, "messageId" to reply.id))
            } catch (e: Exception) {
                if (e is kotlinx.coroutines.CancellationException) throw e
                continue
            }
            if (receipt["queued"] is kotlinx.serialization.json.JsonObject || queuedCloudReplies(key).none { it.id == reply.id }) continue
            val proof = if (receipt == JsonNull || receipt["uncertain"] == JsonPrimitive(true)) {
                try { cloudRecoveryStatus(key, reply.id) }
                catch (e: kotlinx.coroutines.CancellationException) { throw e }
                catch (_: Exception) { CloudRecoveryStatus.Unconfirmed }
            } else CloudRecoveryStatus.Sent
            if (proof == CloudRecoveryStatus.Queued || queuedCloudReplies(key).none { it.id == reply.id }) continue
            val delivered = proof == CloudRecoveryStatus.Sent
            if (!delivered) {
                val phase = if (proof == CloudRecoveryStatus.Retryable) CloudReplyPhase.SendFailed else CloudReplyPhase.Unconfirmed
                if (!recordCloudReplyFailure(key, reply.copy(phase = phase, attempted = true))) continue
            } else if (!confirmCloudReplyFailure(key, reply.id, reply.takeIf { it.detached })) {
                continue
            }
            if (!clearInterruptedCloudReply(key, reply.id)) continue
            if (delivered && cloud.replies[key] == null && reply.didWake) {
                saveCloudReply(key, reply.copy(phase = CloudReplyPhase.Sent))
            }
            updateQueuedCloudReply(key, reply.id)
        }
    }
    private var shownError by mutableStateOf<String?>(null)
    /** An action's failure, for the toast. One being offline explains is left out: the offline line says it already. */
    var lastError: String?
        get() = shownError
        set(value) {
            if (value == null || online || !connectionFailure(value)) shownError = value
        }
    /** What a sleep stopped (#396), shown once and cleared: an interrupted turn must not vanish without a word. */
    var sleepNote by mutableStateOf<String?>(null)
    /** A sleep waiting on the reader's word (#396): what it would stop and its fingerprint, shown before anything is interrupted. */
    var sleepAsk by mutableStateOf<Pair<SessionKey, Pair<List<String>, String>>?>(null)
    /** False while the phone reaches no internet, captive portal included, which every server shares. */
    var online by mutableStateOf(true)
        private set
    private lateinit var network: Network
    /** A server that connected and then failed to read its sessions. */
    val loadErrors = mutableStateMapOf<String, String>()
    /** A transcript that could not be read with nothing of it held yet. */
    val transcriptErrors = mutableStateMapOf<SessionKey, String>()
    /** Transcripts a server read has landed for since launch. */
    var serverRead by mutableStateOf(setOf<SessionKey>())
        private set
    /** An older page that could not be read; the newer turns stay on screen. */
    val olderErrors = mutableStateMapOf<SessionKey, String>()
    var olderLoading by mutableStateOf(setOf<SessionKey>())
        private set
    val tasks = mutableStateMapOf<SessionKey, List<BackgroundTask>>()
    /** The ports a session serves where servers are all its background work is (`session_serving`). */
    val serving = mutableStateMapOf<SessionKey, List<Int>>()
    /** Each server's bots: their chats are theirs, never task rows. */
    var bots by mutableStateOf(mapOf<String, List<Bot>>())
        internal set
    /** Servers whose index and bots were read this launch: before that, an empty list is one not read yet. */
    var listed by mutableStateOf(setOf<String>())
        private set
    var botsRead by mutableStateOf(setOf<String>())
        private set
    /** Servers whose list this launch drew from the cache before any read. */
    var cached by mutableStateOf(setOf<String>())
        private set
    /** Servers down long enough to say so, or refused outright. A quick drop says nothing. */
    var lost by mutableStateOf(setOf<String>())
        private set
    /** Calls whose last read failed: a cut row draws nothing of its own, so it says so instead. */
    var callErrors by mutableStateOf(mapOf<SessionKey, Set<String>>())
        private set
    /** A clone's latest progress line per server and repo, while Attach project waits on it. */
    val cloneProgress = mutableStateMapOf<String, Map<String, String>>()

    /** Bot chats' previews, stall cards and pending agent picks: StoreBots.kt. */
    val botState = BotState()
    /** Wain Cloud: the account's server, its state, task machines and starts under way (#256): StoreCloud.kt. */
    val cloud = CloudModel()
    /** Server sessions' own browsers, watched and driven (#168): StoreBrowser.kt. */
    val browserState = BrowserState()
    val terminals = TerminalState(context.getSharedPreferences("terminal", Context.MODE_PRIVATE))

    /** Each alert-deciding server's switches and chats' own settings (#224): StoreNotify.kt. */
    val notify = mutableStateMapOf<String, NotifyState>()
    /** Where Push keeps this phone's switches, the old per-kind ones included. */
    internal val pushPrefs: SharedPreferences get() = context.getSharedPreferences("push", Context.MODE_PRIVATE)

    /** Each server's newest usage reading per agent, from `live_state` and `usage_changed`. */
    val usage = mutableStateMapOf<String, List<UsageReading>>()
    /** Bumped on every `routines_changed`, so the Routines tab reads again. */
    var routinesRevision by mutableIntStateOf(0)
    /** Bumped on every `library_changed`, so an open bot Library reads again. */
    var libraryRevision by mutableIntStateOf(0)

    /**
     * The one machine the Machines sheet shows, or null for all of them. Kept per device;
     * a pick naming a machine that is gone reads as all.
     */
    var machine by mutableStateOf(prefs.getString("machine", null))
        private set

    var botsCollapsed by mutableStateOf(prefs.getBoolean("botsCollapsed", false))
        private set

    /** The Bots tab keeps one local preference across all spaces. */
    fun toggleBotsCollapsed() {
        botsCollapsed = !botsCollapsed
        prefs.edit().putBoolean("botsCollapsed", botsCollapsed).apply()
    }

    var botSpace by mutableStateOf(prefs.getString("botSpace", null))
        private set

    /** The selected scope belongs to this client. */
    fun showBotSpace(space: String?) {
        botSpace = space
        prefs.edit().putString("botSpace", space).apply()
    }

    fun showMachine(id: String?) {
        machine = id
        prefs.edit().putString("machine", id).apply()
    }

    /** The pick while it names a live machine. */
    val shownMachine: String? get() = machine?.takeIf { m -> live.any { it.id == m } }

    /** The live servers the Machines pick shows: every tab draws from these. */
    val shown: List<Server> get() = shownMachine?.let { m -> live.filter { it.id == m } } ?: live

    /** The pull requests and issues pages' last reads, drawn at once when either opens. */
    val pulls by lazy { PullsModel(this, cache) }
    val issues by lazy { IssuesModel(this, cache) }

    /** A server came up: push hands it this phone's handle, and presence says again what is on screen. */
    val onConnected = mutableListOf<(String) -> Unit>()
    /** A server is about to be removed, while its token can still be read. */
    var onRemoving: (Server) -> Unit = {}

    internal val connections = mutableMapOf<String, Connection>()
    private val statuses = mutableMapOf<SessionKey, StatusEvent>()
    private val marksAt = mutableMapOf<ProjectKey, Long>()
    private val marking = mutableSetOf<ProjectKey>()

    /** Servers with a settled read in flight, so overlapping callers share one. */
    private val settlingHosts = mutableSetOf<String>()

    /** Dismissal writes bump these: a list reply sampled before one carries
     *  the same `modified`, so only an epoch tells it from the live row (#451). */
    private var dismissalEpoch = 0
    private val dismissalEpochs = mutableMapOf<SessionKey, Int>()
    private val downSince = mutableMapOf<String, Long>()
    private val reading = mutableSetOf<String>()
    /** Transcripts opened while their server was down, read once it connects. */
    private val waiting = mutableSetOf<SessionKey>()
    private val callAsks = mutableMapOf<SessionKey, MutableSet<String>>()
    private val callBatch = mutableMapOf<SessionKey, MutableSet<String>>()
    private var listSaving = false

    /** What each paired server last shared, so a copy held back comes back without asking it again. */
    private val shared = mutableMapOf<String, List<Sharing.Machine>>()
    /** Each shared machine's `identity` by `Via.key`, kept across launches so a copy is held back before it ever connects. */
    private val copyIds = mutableStateMapOf<String, String>().apply {
        prefs.getString("copyIds", null)?.let { runCatching { putAll(wireJson.decodeFromString(copyIdsSerializer, it)) } }
    }
    /** Paired servers' `identity`, hashed from their tokens once. */
    private val directIds = mutableMapOf<String, String>()
    /** Paired servers down long enough to count as failing, which lets their copies back. Coming to the front clears `lost`, never this. */
    private val unreachable = mutableSetOf<String>()
    /** A held-back copy's id and the paired server shown in its place, both ways, so an alert tagged with either still lands. */
    private val standIns = mutableMapOf<String, String>()

    fun read(id: String) = id in listed && id in botsRead
    fun known(id: String) = id in cached || read(id)

    init {
        prefs.getString("servers", null)?.let { saved ->
            servers = runCatching { wireJson.decodeFromString(ListSerializer(Server.serializer()), saved) }.getOrDefault(emptyList())
        }
        for (s in servers) if (s.on) start(s)
        watchNetwork()
    }

    private fun watchNetwork() {
        network = Network(context, scope) { up, wake ->
            online = up
            if (!up && shownError?.let(::connectionFailure) == true) shownError = null
            // The network coming back retries every server at once, rather than each sitting out its backoff.
            if (wake) resume(now = true)
        }
        online = network.online
    }

    // Servers

    val live: List<Server> get() = covered.let { c -> servers.filter { it.on && it.id !in c } }

    /**
     * Paired servers shown through a sharing Mac instead, while they are unreachable themselves
     * (#1404): their own rows are the last read's, and would draw every session twice.
     */
    val covered: Set<String>
        get() {
            val shown = servers.mapNotNull { s -> s.via?.let { copyIds[it.key] } }.toSet()
            if (shown.isEmpty()) return emptySet()
            return servers.filter { it.via == null && directId(it.id) in shown }.map { it.id }.toSet()
        }

    /** The server an alert tagged `id` now goes to: a copy held back answers as its paired server, and back. */
    fun shownAs(id: String): String =
        if (servers.any { it.id == id }) id else standIns[id]?.takeIf { s -> servers.any { it.id == s } } ?: id

    private fun directId(id: String): String? = directIds[id] ?: secrets.get(id)?.let(::serverId)?.also { directIds[id] = it }

    private fun twin(via: Via): String? = twinOf(via, copyIds[via.key], servers, unreachable, ::directId)

    /** Brings every share back in line after a paired server came, went or changed state. */
    private fun reshare() {
        for ((parent, machines) in shared.toMap()) share(parent, machines)
    }

    private fun saveCopyIds() {
        prefs.edit().putString("copyIds", wireJson.encodeToString(copyIdsSerializer, copyIds.toMap())).apply()
    }

    fun connection(server: String): Connection? = connections[server]
    fun name(of: String): String = servers.firstOrNull { it.id == of }?.name ?: "Server"
    fun token(server: String): String? = secrets.get(servers.firstOrNull { it.id == server }?.via?.parent ?: server)

    /** The saved server this address or token names: a token is the server's own, so either matching is the same machine. */
    fun saved(url: String, token: String): Server? =
        servers.firstOrNull { it.via == null && (address(it.url) == address(url) || secrets.get(it.id) == token) }

    /** Adds a server, or where it is already saved, takes the new address and token and turns it on. */
    fun addServer(name: String, url: String, token: String) {
        val held = saved(url, token)
        if (held != null) {
            if (address(held.url) == address(url)) {
                if (secrets.get(held.id) != token) updateToken(held.id, token)
                return setServerOn(held.id, true)
            }
            // A tunnel that restarted keeps its token and moves: reconnect, same id, at the new address.
            drop(held.id)
            val moved = held.copy(url = url, on = true)
            servers = servers.map { if (it.id == held.id) moved else it }
            secrets.set(held.id, token)
            directIds.remove(held.id)
            save()
            start(moved)
            return reshare()
        }
        val s = Server(UUID.randomUUID().toString().uppercase(), name, url)
        secrets.set(s.id, token)
        servers = servers + s
        save()
        start(s)
        // Its copy through a Mac goes now, not once it connects: until it fails it is the way in.
        reshare()
    }

    fun removeServer(s: Server) {
        if (machine == s.id) showMachine(null)
        // A copy coming back in its place takes the push handle over on that same server; unregistering
        // would race its registering, and the server drops a handle whatever tag it was given under.
        val heldFor = drawnShares(shared, servers).filter { twin(it) == s.id }
        if (heldFor.isEmpty()) onRemoving(s)
        for (gone in servers.filter { it.via?.parent == s.id }) onRemoving(gone)
        forget(s.id)
        secrets.delete(s.id)
        directIds.remove(s.id)
        if (copyIds.keys.removeAll { it.startsWith("${s.id}/") }) saveCopyIds()
        heldFor.firstOrNull()?.let { standIns[s.id] = relayedId(it.parent, it.machine) }
        save()
        // Only copies held back for this server come back: twin() asks each who it is held for.
        reshare()
    }

    fun renameServer(id: String, name: String) {
        servers = servers.map { if (it.id == id) it.copy(name = name) else it }
        save()
    }

    /** Off drops the connection and all held of it; on connects afresh and reads everything again. */
    fun setServerOn(id: String, on: Boolean) {
        val s = servers.firstOrNull { it.id == id } ?: return
        if (s.on == on) return
        val next = s.copy(on = on)
        servers = servers.map { if (it.id == id) next else it }
        save()
        if (on) start(next) else drop(id)
        reshare()
    }

    /** A new token for a server whose old one was refused, tried at once. */
    fun updateToken(id: String, token: String) {
        secrets.set(id, token)
        directIds.remove(id)
        connections[id]?.update(token)
        for (s in servers) if (s.via?.parent == id) connections[s.id]?.update(token)
        reshare()
    }

    private fun save() {
        prefs.edit().putString("servers", wireJson.encodeToString(ListSerializer(Server.serializer()), servers.filter { it.via == null })).apply()
    }

    private fun forget(id: String) {
        val gone = setOf(id) + servers.filter { it.via?.parent == id }.map { it.id }
        gone.forEach(serverUpdates::forget)
        drop(id)
        transcripts.keys.filter { it.server in gone }.forEach { transcripts.remove(it) }
        servers = servers.filter { it.id != id }
        // Off keeps its list for when it comes back; only removing a server forgets it.
        shared.remove(id)
        gone.forEach { cache.forget(it) }
    }

    /** Transcripts stay: a session left open across off and on is reloaded by `connected`. */
    private fun drop(id: String) {
        for (s in servers.filter { it.via?.parent == id }) {
            drop(s.id)
            servers = servers.filter { it.id != s.id }
        }
        connections.remove(id)?.stop()
        serverState.remove(id)
        items = items.filterKeys { it.server != id }
        asks.keys.filter { it.server == id }.forEach { asks.remove(it) }
        marks.keys.filter { it.server == id }.forEach { marks.remove(it) }
        marksAt.keys.removeAll { it.server == id }
        tasks.keys.filter { it.server == id }.forEach { tasks.remove(it) }
        serving.keys.filter { it.server == id }.forEach { serving.remove(it) }
        queued.keys.filter { it.server == id }.forEach { queued.remove(it) }
        projects = projects - id
        declaredBotSpaces.remove(id)
        bots = bots - id
        loadErrors.remove(id)
        // Its queued flags drew over other servers' rows; redraw them raw.
        if (!heldFlags.remove(id).isNullOrEmpty()) serverState.keys.forEach { scope.launch { loadIndex(it) } }
        listed = listed - id
        botsRead = botsRead - id
        cached = cached - id
        lost = lost - id
        downSince.remove(id)
        unreachable.remove(id)
        notify.remove(id)
        // Its queued flags drew over other servers' rows; reload those rows raw.
        if (!heldFlags.remove(id).isNullOrEmpty()) serverState.keys.forEach { scope.launch { loadIndex(it) } }
    }

    /**
     * Coming back to the front reconnects, and probes a socket still reading connected, which may be
     * dead without knowing it. `now` also asks servers that stopped, as a Retry does.
     */
    fun resume(now: Boolean = false) {
        for ((id, state) in serverState.toMap()) {
            if (state == ConnState.Connected || state is ConnState.Failed) continue
            lost = lost - id
            downSince.remove(id)
            track(id, state)
        }
        for (c in connections.values) if (now) c.retryNow() else c.resume()
    }

    private fun track(id: String, state: ConnState) {
        when (state) {
            ConnState.Connected -> {
                downSince.remove(id)
                lost = lost - id
                if (unreachable.remove(id)) reshare()
            }
            // Waiting cannot fix a refused token or a version apart.
            is ConnState.Failed -> failing(id)
            else -> {
                if (downSince[id] != null) return
                val since = System.currentTimeMillis()
                downSince[id] = since
                scope.launch {
                    delay(LOST_AFTER_MS)
                    if (downSince[id] == since) failing(id)
                }
            }
        }
    }

    /** Down long enough to say so: a paired server's copy through a Mac comes back in its place. */
    private fun failing(id: String) {
        lost = lost + id
        if (servers.any { it.id == id && it.via == null } && unreachable.add(id)) reshare()
    }

    /** One server's Retry: reconnect where it is down, re-read where it is up. */
    fun retry(server: String) {
        if (serverState[server] == ConnState.Connected) scope.launch { loadIndex(server) } else connections[server]?.retryNow()
    }

    suspend fun refresh() {
        for (s in servers.filter { serverState[it.id] == ConnState.Connected }) {
            loadShared(s.id)
            loadIndex(s.id)
            loadProjects(s.id)
            loadMarks(s.id, force = true)
        }
    }

    /** A command on one server, for a screen reading what the store does not hold. */
    suspend fun codexApprovalOptions(server: String, cwd: String): CodexApprovalOptions {
        return try {
            decodeOrNull<CodexApprovalOptions>(call(server, "codex_approval_options", jsonOf("cwd" to cwd)))
                ?: CodexApprovalOptions(reason = "The host did not report its Codex permissions.")
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (error: Exception) {
            CodexApprovalOptions.unavailable(error.message ?: "The host did not report its Codex permissions.")
        }
    }

    suspend fun setCodexApproval(key: SessionKey, choice: Boolean?) {
        try {
            call(key.server, "set_codex_approval", jsonOf("sessionId" to key.id, "choice" to choice))
        } catch (error: WainError) {
            if (!CodexApprovalOptions.keepsLegacyAuto(choice, error.message)) throw error
        }
    }

    /** Checks the actual destination's policy before starting a new task. */
    suspend fun sendNewTask(server: String, args: JsonObject, timeoutMs: Long = 60_000): JsonElement {
        val cwd = args["cwd"].str
        val mode = args["permissionMode"].str
        val confirmed = if (args["harness"].str == "codex" && cwd != null && (mode == "auto" || mode == "manual")) {
            val options = codexApprovalOptions(server, cwd)
            val review = options.reviewForStart(mode, args["codexAutoReview"].bool)
            if (review == null) JsonObject(args - "codexAutoReview")
            else JsonObject(args + ("codexAutoReview" to JsonPrimitive(review)))
        } else args
        return call(server, "send_msg", confirmed, timeoutMs)
    }

    suspend fun call(server: String, cmd: String, args: JsonObject = JsonObject(emptyMap()), timeoutMs: Long = 60_000): JsonElement {
        val c = connections[server] ?: throw WainError("Not connected")
        return c.call(cmd, args, timeoutMs).ok
    }

    private fun start(s: Server) {
        // No token saved connects anyway: the server refuses it, which draws as a refused token.
        val token = secrets.get(s.via?.parent ?: s.id) ?: ""
        val c = Connection(s.id, s.url, token, scope) { online }
        c.via = s.via?.machine
        c.onState = { state ->
            serverState[s.id] = state
            track(s.id, state)
            // A server that stopped answering may be this phone's network, not the server.
            if (state is ConnState.Waiting && ::network.isInitialized) network.suspect()
            if (state == ConnState.Connected) scope.launch { connected(s.id) }
            // Read again on the next connect; a copy held meanwhile could carry stale switches.
            else notify.remove(s.id)
        }
        c.onEvent = { name, frame -> handle(s.id, name, frame) }
        // A proved new public address (#423) replaces the saved one in place:
        // same row, same token, so a relaunched app dials it first.
        c.onAddress = { address ->
            if (s.via == null) {
                val i = servers.indexOfFirst { it.id == s.id }
                if (i >= 0 && address(servers[i].url) != address(address)) {
                    servers = servers.mapIndexed { idx, x -> if (idx == i) x.copy(url = address) else x }
                    save()
                }
            }
        }
        c.onFrame = { browserFrame(s.id, it) }
        connections[s.id] = c
        restoreList(s.id)
        c.resume()
    }

    /**
     * Brings `parent`'s relayed servers in line with what it shares, bar a machine the phone also
     * pairs directly (#1404): that copy is held back while the direct way works, which it does
     * with the Mac off too, and while the direct one is switched off.
     */
    private fun share(parent: String, machines: List<Sharing.Machine>) {
        val p = servers.firstOrNull { it.id == parent && it.via == null } ?: return
        shared[parent] = machines
        if (!drawsShares(p)) return
        for (s in servers.filter { it.via?.parent == parent }) {
            val via = s.via ?: continue
            if (machines.none { it.id == via.machine }) forget(s.id) else twin(via)?.let { hold(s, it) }
        }
        for (m in machines) {
            val id = relayedId(parent, m.id)
            val twin = twin(Via(parent, m.id))
            if (twin != null) {
                standIns[id] = twin
                continue
            }
            if (servers.any { it.id == id }) {
                servers = servers.map { if (it.id == id) it.copy(name = m.name, cloud = m.cloud, cloudBot = m.bot) else it }
                continue
            }
            val s = Server(id, m.name, p.url, via = Via(parent, m.id), cloud = m.cloud, cloudBot = m.bot)
            // Listed under the server it goes through.
            val after = servers.indexOfLast { it.id == parent || it.via?.parent == parent }
            servers = servers.toMutableList().apply { add(after + 1, s) }
            start(s)
        }
    }

    /**
     * Takes a copy off the list for `twin`. A copy that connected handed the phone's push handle
     * to that same server under its own tag, and the server keeps one tag per handle, so the twin
     * takes it back rather than the copy unregistering, which would drop the twin's too.
     */
    private fun hold(s: Server, twin: String) {
        val wasUp = serverState[s.id] == ConnState.Connected
        forget(s.id)
        standIns[s.id] = twin
        standIns.remove(twin)
        if (wasUp && serverState[twin] == ConnState.Connected) onConnected.forEach { it(twin) }
    }

    internal suspend fun loadShared(server: String) {
        if (servers.firstOrNull { it.id == server }?.via != null) return
        // A server from before sharing answers `unknown command`, and shares nothing.
        val sharing = runCatching { decodeOrNull<Sharing>(call(server, "share_machines")) }.getOrNull()
        if (sharing != null) share(server, sharing.machines)
    }

    // Cache

    /** What the list last held of a server, so a cold open draws it before any socket is up. */
    private fun restoreList(id: String) {
        if (items.keys.any { it.server == id }) return
        val held = cache.readList(id) ?: return
        items = items + held.items.associateBy { SessionKey(id, it.sessionId) }
        projects = projects + (id to held.projects)
        bots = bots + (id to held.bots)
        cached = cached + id
    }

    /** Writes every live server's list a moment after the last change, off the main thread. */
    private fun keepList() {
        if (listSaving) return
        listSaving = true
        scope.launch {
            delay(2000)
            listSaving = false
            for (s in live) {
                // Only what both reads answered: a launch trusts this file to say which rows are bots.
                if (!read(s.id)) continue
                val held = CachedList(
                    items.filter { it.key.server == s.id && it.value.archived != true }.values.toList(),
                    projects[s.id].orEmpty(), bots[s.id].orEmpty(),
                )
                withContext(Dispatchers.IO) { cache.writeList(s.id, held) }
            }
        }
    }

    private fun putItems(next: Map<SessionKey, SessionItem>) {
        items = next
        keepList()
    }

    internal fun setItem(key: SessionKey, item: SessionItem?) {
        putItems(if (item == null) items - key else items + (key to item))
    }

    /** A dismissal write's answer, kept on the row so a reopened sheet reads the same list before the next index read. */
    /** The epoch a dismissal write to `key` starts from, to hand its reply. */
    fun dismissalEpoch(key: SessionKey): Int = dismissalEpochs[key] ?: 0

    fun setDismissedPrs(key: SessionKey, prs: List<DismissedPr>, since: Int) {
        // A reply sampled before another client's write loses to the event
        // that write already applied: applying it would put that dismissal
        // back. Untouched, its own event still carries this write (#451).
        if ((dismissalEpochs[key] ?: 0) != since) return
        // A reply arriving before its session_changed is the live write here:
        // bump the epoch now, or the event sees equal URLs and skips its bump.
        if (items[key]?.dismissedPrs != prs) {
            dismissalEpoch += 1
            dismissalEpochs[key] = dismissalEpoch
        }
        items[key]?.let { setItem(key, it.copy(dismissedPrs = prs)) }
    }

    /** A session this phone started, put in the list before its `session_created` lands. */
    fun created(server: String, item: SessionItem) {
        setItem(SessionKey(server, item.sessionId), item)
        scope.launch { loadMarks(server, force = false, only = setOf(item.projectPath)) }
    }

    /** The project list an attach or clone answered with. */
    fun attached(server: String, list: List<Project>) {
        projects = projects + (server to list)
        keepList()
    }

    /** A fresh connection re-reads the index and the tail of every open transcript, so nothing missed while down is lost. */
    private suspend fun connected(server: String) {
        // A copy names who it is only here, the first time; learnt, it may be one to hold back before anything of it is read.
        servers.firstOrNull { it.id == server }?.via?.let { via ->
            val identity = connections[server]?.welcome?.identity
            if (identity != null && copyIds[via.key] != identity) {
                copyIds[via.key] = identity
                saveCopyIds()
                reshare()
            }
        }
        if (servers.none { it.id == server }) return
        scope.launch { flushHeld(server) }
        scope.launch { loadBots(server) }
        scope.launch { loadShared(server) }
        onConnected.forEach { it(server) }
        if (alertsOn(server)) scope.launch { readNotify(server) }
        // Heard on the old socket, so older than the read below; a read never moves `modified`, so a stale `completed` would win.
        statuses.keys.removeAll { it.server == server }
        loadIndex(server)
        // Settled rows may have been dismissed or restored while away — a
        // row this read just dropped may have settled under the same write.
        // Launched, not awaited: `loadSettled` reads every server serially,
        // and missed transcripts below must not wait on a slow host (#451).
        scope.launch { loadSettled(server) }
        val opened = waiting.filter { it.server == server }
        waiting.removeAll(opened.toSet())
        for (key in (transcripts.keys + transcriptErrors.keys + opened).toSet()) if (key.server == server) reload(key)
        // After the transcripts: a mark costs a `gh` call per repo, missed messages must not wait on it.
        loadProjects(server)
        loadBotSpaces(server)
        loadMarks(server, force = false)
    }

    internal suspend fun loadBots(server: String) {
        // A server from before bots answers `unknown command`, and holds none.
        val list = runCatching { decodeList<Bot>(call(server, "list_bots")) }.getOrNull()
        botsRead = botsRead + server
        if (list != null) {
            bots = bots + (server to list)
            keepList()
            loadPreviews(server)
        }
    }

    /** The bot whose chat this session is: one running in its folder. */
    fun bot(key: SessionKey): Bot? {
        val cwd = items[key]?.cwd ?: return null
        return bots[key.server]?.firstOrNull { samePath(it.path, cwd) }
    }

    private suspend fun loadProjects(server: String) {
        runCatching { decodeList<Project>(call(server, "list_projects")) }.getOrNull()?.let {
            projects = projects + (server to it)
            keepList()
        }
    }

    private suspend fun loadBotSpaces(server: String) {
        if (botSpacesBlocked(server) != null) return
        runCatching { decodeList<String>(call(server, "list_bot_spaces")) }.getOrNull()?.let {
            declaredBotSpaces[server] = it
        }
    }

    // PR marks

    private fun repos(server: String): Set<String> =
        items.filter { it.key.server == server && it.value.hidden != true && it.value.archived != true }.values.map { it.projectPath }.toSet()

    /** One `pr_marks` per repo, fresh for two minutes unless forced. A failed read leaves the last good marks. */
    internal suspend fun loadMarks(server: String, force: Boolean, only: Set<String>? = null) {
        if (connections[server] == null) return
        for (path in only ?: repos(server)) {
            val key = ProjectKey(server, path)
            if (key in marking) continue
            if (!force && (marksAt[key]?.let { System.currentTimeMillis() - it < 120_000 } == true)) continue
            marking += key
            try {
                val list = runCatching { decodeList<PrMark>(call(server, "pr_marks", jsonOf("cwd" to path))) }.getOrNull() ?: continue
                marks[key] = list.groupBy { it.headRefName }.mapNotNull { (b, prs) -> pickMark(prs)?.let { b to it } }.toMap()
                marksAt[key] = System.currentTimeMillis()
            } finally {
                marking -= key
            }
        }
    }

    /** One repo's marks read again now, after an action moved its PR. */
    suspend fun refreshMarks(server: String, path: String) = loadMarks(server, force = true, only = setOf(path))

    /** Re-reads every repo holding an open PR — the only mark that moves on its own. Every 30s while on screen. */
    suspend fun pollMarks() {
        for (s in servers.filter { serverState[it.id] == ConnState.Connected }) {
            val now = System.currentTimeMillis()
            val open = marks.keys.filter { k ->
                k.server == s.id && marks[k]?.values?.any { it.state == "OPEN" } == true && now - (marksAt[k] ?: 0) >= 30_000
            }.map { it.path }.toSet()
            if (open.isNotEmpty()) loadMarks(s.id, force = true, only = open)
        }
    }

    fun prMark(key: SessionKey, item: SessionItem): PrMark? =
        // The sidebar's guess: no observed HEAD, which would cost a spawn per row.
        // A PR this session put away marks none of its rows or cards (#451).
        sessionBranch(item.branch, item.worktreeName, item.worktreeRemoved ?: false, null)
            ?.let { marks[ProjectKey(key.server, item.projectPath)]?.get(it) }
            ?.takeUnless { m -> item.dismissedPrs.any { it.url == m.url } }

    /** One server's held flags, read whole. Best effort: an older server refuses and holds nothing. */
    private suspend fun loadHeld(server: String) {
        val flags = runCatching { decodeList<HeldFlag>(call(server, "held_session_flags")) }.getOrNull() ?: return
        val dropped = heldFlags[server].orEmpty().toSet() - flags.toSet()
        heldFlags[server] = flags
        reoverlayHeld()
        // A flag that went away without its owner writing leaves no event to restore the row.
        if (dropped.isNotEmpty()) serverState.keys.forEach { scope.launch { loadIndex(it) } }
    }

    /** Every row redrawn with each server's queued flags over it; a queued delete ends its row. */
    private fun reoverlayHeld() {
        val flags = allHeld
        if (flags.isEmpty()) return
        putItems(items.mapNotNull { (key, item) -> item.overlayingHeld(flags)?.let { key to it } }.toMap())
    }

    private suspend fun loadIndex(server: String) {
        val epoch = dismissalEpoch
        try {
            val list = decodeList<SessionItem>(call(server, "list_session_index_items", jsonOf("archived" to false)))
            loadHeld(server)
            // Settled rows are the settled view's to replace; built apart and written once, so the list redraws once.
            val next = items.filter { it.key.server != server || it.value.archived == true }.toMutableMap()
            for (item in list) {
                val key = SessionKey(server, item.sessionId)
                val overlaid = merged(key, item, epoch).overlayingHeld(allHeld)
                if (overlaid == null) next.remove(key) else next[key] = overlaid
            }
            putItems(next)
            loadErrors.remove(server)
            listed = listed + server
        } catch (e: Exception) {
            // The rows already listed stay; the list says this read failed beside them.
            loadErrors[server] = e.message ?: "Couldn't read sessions"
        }
    }

    /** Settled sessions, read only when the settled view asks: the live read leaves them out. */
    suspend fun loadSettled() {
        var failed: String? = null
        for (s in servers.filter { serverState[it.id] == ConnState.Connected }) {
            failed = loadSettled(s.id) ?: failed
        }
        settledError = failed
    }

    /** One server's settled sessions; a host already being read is shared, not re-asked. */
    suspend fun loadSettled(server: String): String? {
        if (!settlingHosts.add(server)) return null
        try {
            if (serverState[server] != ConnState.Connected) return null
            val epoch = dismissalEpoch
            val held = items.filter { it.key.server == server && it.value.archived == true }.mapValues { it.value.modified }
            val read = runCatching { decodeList<SessionItem>(call(server, "list_session_index_items", jsonOf("archived" to true))) }
            val list = read.getOrNull() ?: return read.exceptionOrNull()?.message ?: "The server didn't answer."
            val listedIds = list.map { it.sessionId }.toSet()
            val next = items.toMutableMap()
            // A row the reply leaves out was deleted, unless an event moved it meanwhile.
            for ((key, modified) in held) if (key.id !in listedIds) {
                val now = next[key]
                if (now != null && now.archived == true && now.modified == modified) next.remove(key)
            }
            for (item in list) {
                val key = SessionKey(server, item.sessionId)
                val overlaid = merged(key, item, epoch).overlayingHeld(allHeld)
                if (overlaid == null) next.remove(key) else next[key] = overlaid
            }
            putItems(next)
            return null
        } finally {
            settlingHosts.remove(server)
        }
    }

    /** Why the last settled read failed on a server, so the settled view offers Retry rather than "Nothing settled." */
    /** Moves when any client saves a draft or this one drops one: the drafts view reads again. */
    var draftsRevision by mutableIntStateOf(0)
    /** Per server, moves on each `secrets_changed`: Settings › Vault reads again. */
    val secretsRevision = mutableStateMapOf<String, Int>()

    var settledError by mutableStateOf<String?>(null)
        private set

    /** A status event that arrived while a read was out is newer than the read, so it wins. */
    internal fun merged(key: SessionKey, read: SessionItem, epoch: Int = dismissalEpoch): SessionItem {
        dropStalePick(key, read)
        // A read sampled before a live dismissal holds older dismissals than
        // the row an event installed since. Dismissal writes leave `modified`
        // unchanged, so the epoch is what tells them apart.
        val held = items[key]?.takeIf { read.modified < it.modified || (dismissalEpochs[key] ?: 0) > epoch }
        // Sleeping rides along only on the modified-newer branch: sleep/wake
        // writes move `modified`, so a held row newer by that clock carries
        // the current sleeping; on the dismissal-epoch branch alone the
        // read's own sleeping is the newer-or-equal sample and stands.
        val base = if (held != null) {
            // The preserved sleeping carries held's modified with it: the
            // stale-reply guard compares timestamps, so keeping the stale
            // read's would let the next older sample overwrite this wake.
            if (read.modified < held.modified) read.copy(dismissedPrs = held.dismissedPrs, sleeping = held.sleeping, modified = held.modified)
            else read.copy(dismissedPrs = held.dismissedPrs)
        } else read
        val s = statuses[key] ?: return base
        val m = s.modified ?: return base
        return if (m >= base.modified) base.copy(status = s.status, modified = m, finished = s.finished ?: base.finished) else base
    }

    // Sessions

    /**
     * What the list draws, in the desktop sidebar's project groups (#453): the live
     * sessions or the settled ones, narrowed to one project by name — by name, so a
     * repo on two machines is one project.
     */
    fun runs(project: String?, settled: Boolean = false): List<ProjectRun> {
        val chats = bots.mapValues { (_, list) -> list.map { it.path } }
        val hidden = covered
        val only = shownMachine
        val list = items.filter { (key, item) ->
            key.server !in hidden && (only == null || key.server == only) && item.hidden != true && (item.archived == true) == settled &&
                (project == null || project == item.project) &&
                // A bot's chat is its row in the bots section, never a task row.
                !(!settled && chats[key.server].orEmpty().any { samePath(it, item.cwd) }) &&
                // The index lands before the bots, and a bot's chat would draw as a task row until they do.
                (settled || known(key.server))
        }.map { Entry(it.key, it.value) }
        return projectRuns(list, pins = !settled, stage = { stage(it.key, it.item) },
            group = { groupOf(it) }, order = projectGroupOrder())
    }

    /** A project's identity here, the desktop's `projectKey`: its remote, else this machine's path. */
    private fun keyOf(p: Project, server: String) = p.remote ?: "$server|${p.path}"

    /** Every checkout of the group [key], across [servers] or every machine held. */
    private fun checkouts(key: String, servers: Set<String>? = null): List<Pair<String, Project>> =
        projects.entries.filter { servers == null || it.key in servers }
            .flatMap { (s, list) -> list.map { s to it } }.filter { (s, p) -> keyOf(p, s) == key }

    /** UTF-8 byte order, the server's tie-break (#453 review): JVM string
     * order is UTF-16 code units, which disagrees on astral characters. */
    private fun byteCompare(a: String?, b: String?): Int {
        val ea = (a ?: "").toByteArray(Charsets.UTF_8)
        val eb = (b ?: "").toByteArray(Charsets.UTF_8)
        for (i in 0 until minOf(ea.size, eb.size)) {
            val d = (ea[i].toInt() and 0xFF) - (eb[i].toInt() and 0xFF)
            if (d != 0) return d
        }
        return ea.size - eb.size
    }

    /** The group a session belongs to, label and collapsed state inherited across checkouts. */
    private fun groupOf(e: Entry): GroupInfo {
        val path = e.item.projectPath
        if (path.isEmpty()) return GroupInfo("", "No project", false, false)
        val p = projects[e.key.server].orEmpty().firstOrNull { it.path == path }
            ?: return GroupInfo("${e.key.server}|$path", path.trimEnd('/').substringAfterLast('/'), false, false)
        val key = keyOf(p, e.key.server)
        // Scoped to the shown machines, first connected checkout authoritative —
        // an unreachable stale flag cannot veto an expansion (#453 review).
        var sibs = checkouts(key, shown.map { it.id }.toSet())
        if (sibs.isEmpty()) sibs = checkouts(key)
        val pool = sibs.filter { serverState[it.first] == ConnState.Connected }
        val authority = pool.ifEmpty { sibs }
        // Each field's newest write wins, clear included (#453 review).
        // Ranked by instant with bytewise payload ties (#453 review): a
        // malformed or offset stamp must not outrank a valid UTC one.
        fun stamped(at: (Project) -> String?): List<Pair<Project, Instant>> =
            sibs.map { it.second }.mapNotNull { p -> at(p)?.let { s -> runCatching { Instant.parse(s) }.getOrNull()?.let { p to it } } }
        val labelWinner = stamped({ it.labelAt }).maxWithOrNull { a, b ->
            val c = a.second.compareTo(b.second)
            if (c != 0) c else byteCompare(a.first.displayName, b.first.displayName)
        }?.first
        val collapsedWinner = stamped({ it.collapsedAt }).maxWithOrNull(compareBy<Pair<Project, Instant>>({ it.second }, { it.first.collapsed }))?.first
        val own = if (serverState[e.key.server] == ConnState.Connected) p.displayName else null
        val label = labelWinner?.let { it.displayName ?: it.name }
            ?: own ?: authority.firstNotNullOfOrNull { it.second.displayName }
            ?: sibs.firstNotNullOfOrNull { it.second.displayName } ?: p.name
        val collapsed = collapsedWinner?.collapsed ?: (authority.firstOrNull()?.second?.collapsed == true)
        return GroupInfo(key, label, collapsed, true)
    }

    /** The merged group order as this device last arranged it (#453 review):
     * a per-host list cannot express A on one host ordered against B on
     * another, so the merged order persists here, as the desktop's does. */
    var storedGroupOrder by mutableStateOf(
        prefs.getString("projectGroupOrder", null)?.split("\u0001")?.filter { it.isNotEmpty() } ?: emptyList()
    )

    /** Group keys: the stored merged order first, then any group the shown
     * machines' project lists first meet afterward. */
    fun projectGroupOrder(): List<String> {
        val order = storedGroupOrder.toMutableList()
        for (s in shown) for (p in projects[s.id].orEmpty()) {
            val k = keyOf(p, s.id)
            if (k !in order) order += k
        }
        return order
    }

    /** One revision for a whole group action (#453 review): now, advanced
     * past every stamp the group already carries. The server stamps past
     * its own again on receipt, so no host clock can let an older action win. */
    /** Revisions already handed out this session, per group (#453 review):
     * two edits in flight must not share one, or the tie-break would let
     * the earlier intent win over the later. */
    private val issuedGroupRevisions = mutableMapOf<String, Long>()

    private fun nextGroupRevision(key: String): String {
        // Integer epoch milliseconds, as the server stores them: holding
        // finer Instants could land two revisions inside one truncated stamp.
        var ms = System.currentTimeMillis()
        val newestMs = checkouts(key).flatMap { listOf(it.second.labelAt, it.second.collapsedAt) }
            .filterNotNull().mapNotNull { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() }.maxOrNull()
        if (newestMs != null && ms <= newestMs) ms = newestMs + 1
        issuedGroupRevisions[key]?.let { if (ms <= it) ms = it + 1 }
        issuedGroupRevisions[key] = ms
        return Instant.ofEpochMilli(ms).toString()
    }

    /** Renames a group on every checkout it spans (#453); a blank name clears to the folder name. */
    suspend fun renameProjectGroup(key: String, name: String?) {
        val at = nextGroupRevision(key)
        for ((server, p) in checkouts(key)) {
            runCatching { decodeList<Project>(call(server, "rename_project", jsonOf("path" to p.path, "name" to name, "at" to at))) }
                .getOrNull()?.let { projects = projects + (server to it) }
        }
    }

    /** Collapses or expands a group on every checkout it spans. Sessions keep running. */
    suspend fun setProjectCollapsed(key: String, collapsed: Boolean) {
        val at = nextGroupRevision(key)
        for ((server, p) in checkouts(key)) {
            runCatching { decodeList<Project>(call(server, "set_project_collapsed", jsonOf("path" to p.path, "collapsed" to collapsed, "at" to at))) }
                .getOrNull()?.let { projects = projects + (server to it) }
        }
    }

    /** Moves a dragged group beside [target] (#453); each shown machine's list takes the same places. */
    suspend fun moveProjectGroup(key: String, target: String, after: Boolean) {
        val order = projectGroupOrder().toMutableList()
        val from = order.indexOf(key); val t = order.indexOf(target)
        if (from < 0 || t < 0) return
        order.removeAt(from)
        val at = if (after) (if (t > from) t else t + 1) else (if (t > from) t - 1 else t)
        order.add(at.coerceIn(0, order.size), key)
        storedGroupOrder = order
        prefs.edit().putString("projectGroupOrder", order.joinToString("\u0001")).apply()
        for (s in shown) {
            val server = s.id
            val mine = projects[server].orEmpty()
            if (mine.isEmpty()) continue
            var share = mine.map { keyOf(it, server) to it.path }.toMutableList()
            val wanted = order.flatMap { k -> share.filter { it.first == k }.map { it.second } }
            for ((i, path) in wanted.withIndex()) {
                val cur = share.indexOfFirst { it.second == path }
                if (cur < 0 || cur == i) continue
                runCatching { decodeList<Project>(call(server, "move_project", jsonOf("path" to path, "delta" to (i - cur)))) }
                    .getOrNull()?.let { projects = projects + (server to it) }
                share.add(i, share.removeAt(cur))
            }
        }
    }

    /** The desktop's `sessionState`: a merged PR holds its session whatever the turn says. */
    private fun stage(key: SessionKey, item: SessionItem): Stage {
        if (isAsking(key)) return Stage.Asking
        val mark = prMark(key, item)
        val open = if (mark?.state == "OPEN") mark else null
        if (open == null && mark?.state == "MERGED") return Stage.Merged
        if (item.status == "completed") return if (open == null) Stage.Completed else Stage.UnreadPr
        if (open == null) return Stage.Idle
        return if (open.checksState == "RUNNING") Stage.Checks else Stage.Pr
    }

    fun isAsking(key: SessionKey) = !asks[key].isNullOrEmpty()

    /** Background work the agent waits on: tasks, unless they are only a server left up for the reader. */
    fun inBackground(key: SessionKey) = !tasks[key].isNullOrEmpty() && serving[key].isNullOrEmpty()

    suspend fun open(key: SessionKey) {
        load(key)
        val item = items[key]
        if (item?.status == "completed") {
            setItem(key, item.copy(status = "idle"))
            runCatching { call(key.server, "mark_session_read", jsonOf("sessionId" to key.id, "read" to true)) }
        }
    }

    /** Starts following a transcript: what was read last time draws at once, and the read lays the newest turns over it. */
    suspend fun load(key: SessionKey) {
        if (transcripts[key] != null) return
        val held = withContext(Dispatchers.IO) { cache.readTranscript(key)?.let { Snapshot.decode(it) } }
        if (held != null && transcripts[key] == null) transcripts[key] = Transcript.of(held.events, held.olderBefore)
        // Down, the connect reads it: a read now only fails.
        if (serverState[key.server] != ConnState.Connected) {
            waiting += key
            return
        }
        // In the store's scope, one per chat: a screen that leaves cancels only its wait, never the
        // read, which a later open would skip since the held copy already stands in for it.
        val read = firstReads[key] ?: scope.launch(start = CoroutineStart.LAZY) {
            try { reload(key) } finally { firstReads.remove(key) }
        }.also { firstReads[key] = it; it.start() }
        read.join()
    }

    private val firstReads = mutableMapOf<SessionKey, Job>()

    fun isLoading(key: SessionKey) = transcripts[key] == null && transcriptErrors[key] == null

    /** A chat's first read since launch is out: said once per chat, later opens read quietly. */
    fun checking(key: SessionKey) = key !in serverRead && transcriptErrors[key] == null && serverState[key.server] == ConnState.Connected

    fun retryLoad(key: SessionKey) {
        if (serverState[key.server] == ConnState.Connected) scope.launch { reload(key) } else connections[key.server]?.retryNow()
    }

    /**
     * Re-reads the newest turns and lays them over what is held: older pages the read starts
     * inside are kept, the read's own events follow in log order, and anything that arrived live
     * while it was out goes last. A held event keeps its held copy, since a call a row read whole
     * stays whole under the cut copy the read brings.
     */
    private suspend fun reload(key: SessionKey) {
        val c = connections[key.server] ?: return
        val before = transcripts[key]?.ids.orEmpty()
        try {
            val reply = c.call("get_session_by_id", readArgs(key, jsonOf("sessionId" to key.id, "turns" to 8)))
            val tail = withContext(Dispatchers.Default) { Snapshot.decode(reply.ok) }
            val snap = tail?.let { toTurnStart(it) { at -> page(c, key, at, 1) } }
            if (tail != null && snap != null) {
                // A read made whole from several is not the reply to keep: drawn from the cache, it would open short.
                if (snap.events.size == tail.events.size) {
                    val raw = reply.ok.toString()
                    scope.launch(Dispatchers.IO) { cache.writeTranscript(key, raw) }
                }
            } else {
                // Deleted from another client. Said, or the transcript waits on a read that already answered.
                transcriptErrors[key] = "Session not found."
                return
            }
            val readIds = snap.events.map { it.id }.toSet()
            val held = transcripts[key]?.events.orEmpty()
            val heldById = held.associateBy { it.id }
            val live = held.filter { it.id !in before && it.id !in readIds }
            val first = snap.events.firstOrNull()
            val i = first?.let { f -> held.indexOfFirst { it.id == f.id } } ?: -1
            val older = if (i > 0) held.subList(0, i) else emptyList()
            val olderBefore = if (i >= 0) transcripts[key]?.olderBefore else snap.olderBefore
            transcripts[key] = Transcript.of(older + snap.events.map { heldById[it.id] ?: it } + live, olderBefore)
            transcriptErrors.remove(key)
            serverRead = serverRead + key
        } catch (e: CancellationException) {
            // The screen that asked left or restarted its effect (an unread chat's open marks it read,
            // which restarts the status-keyed one): nothing failed, and the next read answers.
            throw e
        } catch (e: Exception) {
            transcriptErrors[key] = e.message ?: "Couldn't load"
        }
    }

    /**
     * How a transcript is asked for, the desktop's `readAs`: a bot's chat as the conversation alone,
     * anything else over a network with its tool bodies cut, which a row reads by its call.
     */
    private fun readArgs(key: SessionKey, args: JsonObject): JsonObject =
        JsonObject(args + if (bot(key) != null) mapOf("bot" to JsonPrimitive(true)) else mapOf("lite" to JsonPrimitive(true)))

    fun callFailed(key: SessionKey, callId: String) = callErrors[key]?.contains(callId) == true

    /** Reads one tool call's whole events for a row whose body a `lite` read cut. Asks within a frame go out as one read. */
    fun completeCall(key: SessionKey, callId: String) {
        if (callAsks[key]?.contains(callId) == true) return
        callAsks.getOrPut(key) { mutableSetOf() } += callId
        val first = callBatch.isEmpty()
        callBatch.getOrPut(key) { mutableSetOf() } += callId
        if (!first) return
        scope.launch {
            delay(16)
            val batch = callBatch.toMap()
            callBatch.clear()
            for ((k, ids) in batch) scope.launch { readCalls(k, ids.toSet()) }
        }
    }

    private suspend fun readCalls(key: SessionKey, ids: Set<String>) {
        try {
            val whole = AgentEvent.list(call(key.server, "get_session_calls", jsonOf("sessionId" to key.id, "callIds" to ids.toList())))
            callErrors = callErrors + (key to (callErrors[key].orEmpty() - ids))
            val byId = whole.associateBy { it.id }
            val t = transcripts[key] ?: return
            if (byId.isEmpty()) return
            transcripts[key] = t.copy(events = t.events.map { byId[it.id] ?: it })
        } catch (e: Exception) {
            callErrors = callErrors + (key to (callErrors[key].orEmpty() + ids))
        } finally {
            callAsks[key]?.removeAll(ids)
        }
    }

    /** The [turns] turns written before byte [before], read as this transcript is. */
    private suspend fun page(c: Connection, key: SessionKey, before: Int, turns: Int): Snapshot {
        val reply = c.call("get_session_page", readArgs(key, jsonOf("sessionId" to key.id, "before" to before, "turns" to turns)))
        return withContext(Dispatchers.Default) { Snapshot.decode(reply.ok) } ?: throw WainError("Session not found.")
    }

    fun loadOlder(key: SessionKey) {
        val c = connections[key.server] ?: return
        val before = transcripts[key]?.olderBefore ?: return
        if (key in olderLoading) return
        olderLoading = olderLoading + key
        olderErrors.remove(key)
        scope.launch {
            try {
                val page = toTurnStart(page(c, key, before, 16)) { at -> page(c, key, at, 1) }
                val t = transcripts[key] ?: return@launch
                val older = page.events.filter { it.id !in t.ids }
                transcripts[key] = Transcript(older + t.events, t.ids + older.map { it.id }, page.olderBefore)
            } catch (e: Exception) {
                olderErrors[key] = e.message ?: "Couldn't load"
            } finally {
                olderLoading = olderLoading - key
            }
        }
    }

    /**
     * Sends a reply carrying the session's own recorded settings back, so `send_msg` finds nothing
     * changed and respawns nothing. They are read fresh first: another client moving the model
     * broadcasts nothing, and a held copy sent back would undo its change. Each pick that is null
     * keeps the session's as just re-read. Another `harness` moves the task there first (#1417).
     */
    suspend fun send(
        key: SessionKey, text: String, model: String? = null, effort: String? = null,
        stance: String? = null, fast: Boolean? = null, effortMoved: Boolean = false, harness: String? = null,
        messageId: String? = null, needsRetryProof: Boolean = false, attachments: List<String> = emptyList(),
    ): Boolean {
        return try {
            if (messageId != null && cloudNeedsWake(key.server)) {
                cloud.replies[key]?.let { saveCloudReply(key, it.copy(phase = CloudReplyPhase.Waking, didWake = true)) }
            }
            wakeIfCloud(key.server)
            if (messageId != null) cloud.replies[key]?.let { saveCloudReply(key, it.copy(phase = CloudReplyPhase.Sending)) }
            val c = connections[key.server] ?: throw WainError("Not connected")
            if (messageId != null) {
                try {
                    val receipt = c.call("cloud_task_message_status", jsonOf("sessionId" to key.id, "messageId" to messageId)).ok
                    if (receipt != kotlinx.serialization.json.JsonNull) {
                        if (receipt["uncertain"] == JsonPrimitive(true)) throw WainError("Couldn’t send your message")
                        if (receipt["queued"] is kotlinx.serialization.json.JsonObject) {
                            cloud.replies[key]?.let { check(updateQueuedCloudReply(key, messageId, it)) { "Couldn’t save your draft." } }
                        }
                        return true
                    }
                } catch (error: WainError) {
                    if (error.message?.contains("unknown command") != true) throw error
                }
                if (needsRetryProof && cloudRecoveryStatus(key, messageId) != CloudRecoveryStatus.Retryable) {
                    throw WainError("Delivery unconfirmed")
                }
            }
            var item = decodeOrNull<SessionItem>(c.call("get_session_by_id", jsonOf("sessionId" to key.id, "turns" to 0)).ok)
                ?: throw WainError("Session not found")
            setItem(key, merged(key, item))
            if (harness != null && harness != item.harness) {
                switchAgent(c, key, merged(key, item), harness, model ?: item.model, effort, stance, fast)
                item = item.copy(harness = harness)
            }
            val heard = announced[key]
            val sent = item.copy(
                model = model ?: item.model,
                effort = if (effortMoved) effort else effort ?: item.effort,
                permissionMode = Picks.taskStance(item.harness, stance ?: item.permissionMode),
                fast = fast ?: item.fast ?: false,
            )
            if (messageId != null) {
                cloud.replies[key]?.let {
                    val phase = if (sent.harness == "opencode") CloudReplyPhase.Dispatching else CloudReplyPhase.Sending
                    check(saveCloudReply(key, it.copy(phase = phase, attempted = true))) { "Couldn’t save your draft." }
                }
            }
            // Watched from here (#515): a cold chat compacts before this
            // prompt goes out, and `apply` narrates that wait.
            if (messageId == null) compactSends[key] = CompactSend()
            val reply = c.call(
                "send_msg",
                jsonOf(
                    "sessionId" to key.id,
                    "prompt" to text,
                    "attachmentPaths" to attachments,
                    "harness" to sent.harness,
                    "model" to sent.model,
                    "effort" to sent.effort,
                    "permissionMode" to sent.permissionMode,
                    "fast" to sent.fast,
                    "cwd" to item.cwd,
                    "branch" to null,
                    "useWorktree" to false,
                    "worktreeName" to null,
                    "baseRef" to null,
                    "isNewSession" to false,
                    "messageId" to messageId,
                    *sentFrom(),
                ),
                // A cold send may compact first, which the server waits out on
                // this call: 660s keeps the phone from timing out mid-wait and
                // retrying a message the server is about to deliver — past
                // the host's own bound for a pi prompt still compacting
                // before it accepts.
                660_000,
            ).ok
            decodeOrNull<SessionItem>(reply["snapshot"])?.let { setItem(SessionKey(key.server, it.sessionId), it) }
            // What `send_msg` wrote to the index, for a server too old to say so in `session_changed`:
            // without it the dock falls back to the model the session just left. A newer server's word
            // wins, since it may have refused a pick. An unset model keeps the old.
            if (announced[key] == heard) items[key]?.let {
                setItem(key, it.copy(model = sent.model.ifEmpty { it.model }, effort = sent.effort, permissionMode = sent.permissionMode, fast = sent.fast))
            }
            // By id: the server's `queue_changed` usually lands before this reply.
            decodeOrNull<Queued>(reply["queued"])?.let { q ->
                if (messageId == null && queued[key]?.contains(q) != true) queued[key] = queued[key].orEmpty() + q
                if (messageId != null) {
                    cloud.replies[key]?.let { check(updateQueuedCloudReply(key, messageId, it)) { "Couldn’t save your draft." } }
                }
            }
            sends[key] = (sends[key] ?: 0) + 1
            // A warm send never showed a phase: its watch ends here. One
            // that showed Compacting keeps its watch until `apply` sees the
            // reader's own message land.
            if (compactSends[key]?.phase == null) compactSends.remove(key)
            true
        } catch (e: Exception) {
            compactSends.remove(key)
            compactPhases.remove(key)
            if (messageId != null) cloud.replies[key]?.takeIf { it.id == messageId }?.let {
                val proof = if (it.attempted == true && e !is kotlinx.coroutines.CancellationException) {
                    try { cloudRecoveryStatus(key, messageId) }
                    catch (cancelled: kotlinx.coroutines.CancellationException) { throw cancelled }
                    catch (_: Exception) { CloudRecoveryStatus.Unconfirmed }
                } else null
                if (proof == CloudRecoveryStatus.Sent) return true
                if (proof == CloudRecoveryStatus.Queued &&
                    updateQueuedCloudReply(key, messageId, it)) return true
                val phase = when {
                    proof == CloudRecoveryStatus.Retryable -> CloudReplyPhase.SendFailed
                    it.attempted == true -> CloudReplyPhase.Unconfirmed
                    it.phase == CloudReplyPhase.Waking -> CloudReplyPhase.WakeFailed
                    else -> CloudReplyPhase.SendFailed
                }
                val failure = it.copy(phase = phase)
                if (recordCloudReplyFailure(key, failure)) saveCloudReply(key, null)
                else saveCloudReply(key, failure)
            }
            if (e is kotlinx.coroutines.CancellationException) throw e
            lastError = e.message
            false
        }
    }

    /**
     * Moves a task to `harness` ahead of the send that picked it. Its own command, so a server from
     * before #1417 refuses it and nothing is sent, rather than the old agent answering.
     */
    private suspend fun switchAgent(
        c: Connection, key: SessionKey, item: SessionItem, harness: String, model: String, effort: String?, stance: String?, fast: Boolean?,
    ) {
        val name = Picks.agentLabels[harness] ?: harness
        // The switch stops the agent, which would cut its turn off.
        if (item.busy) throw WainError("Wait for this turn to finish before switching to $name.")
        try {
            c.call(
                "switch_agent",
                jsonOf(
                    "sessionId" to key.id, "harness" to harness, "model" to model, "effort" to effort,
                    "permissionMode" to Picks.taskStance(harness, stance ?: item.permissionMode), "fast" to (fast ?: item.fast ?: false),
                ),
            )
        } catch (e: WainError) {
            throw if (e.message.orEmpty().contains("unknown command")) WainError("Update this server to switch a task to $name.") else e
        }
        botState.unsent.remove(key)
    }

    /** The reader's emoji on a bot's message `messageId`. The badge and the bot's answer come back as events. */
    fun react(key: SessionKey, messageId: String, emoji: String) = scope.launch {
        runCatching { call(key.server, "react_to_message", jsonOf("sessionId" to key.id, "messageId" to messageId, "emoji" to emoji)) }
            .onFailure { lastError = it.message }
    }

    fun interrupt(key: SessionKey) = scope.launch {
        runCatching { call(key.server, "interrupt_session", jsonOf("sessionId" to key.id)) }.onFailure { lastError = it.message }
    }

    suspend fun respond(key: SessionKey, requestId: String, optionId: String): Boolean = try {
        answerCard(key, "respond_permission", jsonOf("sessionId" to key.id, "requestId" to requestId, "optionId" to optionId), listOf(requestId))
        retire(key, requestId)
        true
    } catch (e: Exception) {
        lastError = e.message
        false
    }

    /** Answers keyed by each question's own text, which is how the CLI matches them. */
    suspend fun answer(key: SessionKey, requestId: String, answers: Map<String, String>): Boolean = try {
        answerCard(key, "answer_questions", jsonOf("sessionId" to key.id, "requestId" to requestId, "answers" to answers), listOf(requestId))
        retire(key, requestId)
        true
    } catch (e: Exception) {
        lastError = e.message
        false
    }

    /**
     * Answers `wain secret request`: a pasted `value`, the saved one named `from`, or neither to
     * decline. The value goes to the session's own server and nowhere else on the phone.
     */
    /** Declines a login card (#168); a relayed one goes on through the bot's server. Closes on the answer that follows. */
    suspend fun declineLogin(key: SessionKey, requestId: String) {
        call(key.server, "decline_browser_login", jsonOf("sessionId" to key.id, "requestId" to requestId))
        retire(key, requestId)
    }

    suspend fun answerSecret(
        key: SessionKey, requestId: String, value: String?, keep: Boolean, useSaved: Boolean, always: Boolean, from: String?,
    ) {
        val args = jsonOf(
            "sessionId" to key.id, "requestId" to requestId, "value" to value, "keep" to keep,
            "useSaved" to useSaved, "always" to always, "from" to from,
        )
        answerSecretCard(key, "answer_secret_request", args, listOf(requestId), declined = value == null && !useSaved)
        retire(key, requestId)
    }

    /** Answers a grouped secret card whole, one `secretReply` per row, so the agent gets one prompt. */
    suspend fun answerSecrets(key: SessionKey, answers: List<Map<String, Any>>) {
        val ids = answers.map { it["requestId"] as String }
        val args = jsonOf("sessionId" to key.id, "answers" to answers)
        answerSecretCard(key, "answer_secret_requests", args, ids, declined = answers.all { it.size == 1 })
        ids.forEach { retire(key, it) }
    }

    private val heldAnswers = HeldAnswers()

    /**
     * Answers a card on its session's server. Where that server can't be reached, the card closes
     * here at once and the answer goes once it is back ([HeldAnswers]).
     */
    private suspend fun answerCard(key: SessionKey, cmd: String, args: kotlinx.serialization.json.JsonObject, requestIds: List<String>) {
        if (serverState[key.server] == ConnState.Connected) {
            try {
                call(key.server, cmd, args)
                return
            } catch (e: Exception) {
                if (serverState[key.server] == ConnState.Connected) throw e
            }
        }
        heldAnswers.hold(HeldAnswers.Held(key.server, cmd, args, requestIds))
    }

    /** A decline is held like any answer; a value first wakes a machine this phone can wake. */
    private suspend fun answerSecretCard(key: SessionKey, cmd: String, args: kotlinx.serialization.json.JsonObject, requestIds: List<String>, declined: Boolean) {
        if (declined) return answerCard(key, cmd, args, requestIds)
        if (serverState[key.server] != ConnState.Connected) {
            runCatching { wakeIfCloud(key.server) }
            if (serverState[key.server] != ConnState.Connected) {
                val home = servers.firstOrNull { it.via == null && it.id != key.server && serverState[it.id] == ConnState.Connected }
                if (home != null) {
                    runCatching { call(home.id, "resume_boat", jsonOf("id" to key.server)) }
                    connections[key.server]?.retryNow()
                }
            }
        }
        call(key.server, cmd, args)
    }

    private suspend fun flushHeld(server: String) =
        heldAnswers.flush(server, up = { serverState[server] == ConnState.Connected }) { call(server, it.cmd, it.args) }

    private fun retire(key: SessionKey, requestId: String) {
        asks[key]?.let { list -> asks[key] = list.filter { it.payload.askId != requestId } }
    }

    /** The agents a server runs, for the reply dock's agent row. */
    suspend fun agents(server: String): List<com.wainhq.wain.model.AgentAvailability> =
        runCatching { decodeList<com.wainhq.wain.model.AgentAvailability>(call(server, "agent_availability")) }.getOrDefault(emptyList())

    /** The models a harness offers on a server, for the reply dock's picks. */
    suspend fun models(server: String, harness: String): List<com.wainhq.wain.model.Model> =
        runCatching { decodeList<com.wainhq.wain.model.Model>(call(server, "list_models", jsonOf("harness" to harness))) }.getOrDefault(emptyList())

    // Events

    private fun handle(server: String, name: String, frame: JsonObject) {
        val payload = frame["payload"]
        botFrame(server, name, payload)
        browserEvent(server, name, payload)
        terminalEvent(server, name, payload)
        when (name) {
            "agent_event" -> AgentEvent.decode(payload)?.let { apply(SessionKey(server, it.sessionId), it) }
            "live_state" -> {
                val live = payload ?: return
                // `agent_sign_in` is never logged, so one sent while this socket was down is gone.
                if (cloud.starts.isNotEmpty()) scope.launch { recheckSignIns(server) }
                // Replaces what is held: a card answered while the socket was down goes.
                asks.keys.filter { it.server == server }.forEach { asks.remove(it) }
                tasks.keys.filter { it.server == server }.forEach { tasks.remove(it) }
                // Open secret and login cards ride apart from `asks`, logged and outliving the turn; absent from an older server.
                for (a in AgentEvent.list(live["asks"]) + AgentEvent.list(live["secrets"]) + AgentEvent.list(live["logins"])) {
                    // Answered here while it was down: closed until that answer lands.
                    if (heldAnswers.has(a.payload.askId)) continue
                    val k = SessionKey(server, a.sessionId)
                    if (asks[k].orEmpty().none { it.payload.askId == a.payload.askId }) asks[k] = asks[k].orEmpty() + a
                }
                for (t in AgentEvent.list(live["tasks"])) {
                    (t.payload as? Payload.BackgroundTasks)?.let { tasks[SessionKey(server, t.sessionId)] = it.tasks }
                }
                live["queued"]?.let { held ->
                    queued.keys.filter { it.server == server }.forEach { queued.remove(it) }
                    for (q in decodeList<QueueChanged>(held)) if (q.queued.isNotEmpty()) queued[SessionKey(server, q.sessionId)] = q.queued
                }
                // Absent from a server older than usage readings: it has none to show.
                usage[server] = UsageReading.list(live["usage"])
                serving.keys.filter { it.server == server }.forEach { serving.remove(it) }
                for (s in decodeList<ServingEvent>(live["serving"])) if (s.ports.isNotEmpty()) serving[SessionKey(server, s.sessionId)] = s.ports
            }
            "session_serving" -> decodeOrNull<ServingEvent>(payload)?.let { s ->
                val k = SessionKey(server, s.sessionId)
                if (s.ports.isEmpty()) serving.remove(k) else serving[k] = s.ports
            }
            // A Set aside or Archive queued or landed on this server: redraw its rows.
            "held_flags_changed" -> scope.launch { loadHeld(server) }
            "queue_changed" -> decodeOrNull<QueueChanged>(payload)?.let { q ->
                // Every client's sends, the desktop's and the CLI's included; `send_msg` answers only its caller.
                val k = SessionKey(server, q.sessionId)
                if (q.queued.isEmpty()) queued.remove(k) else queued[k] = q.queued
            }
            "session_status" -> decodeOrNull<StatusEvent>(payload)?.let { s ->
                val key = SessionKey(server, s.sessionId)
                statuses[key] = s
                notice(key)
                val item = items[key]
                val ended = item?.busy == true && s.status != "in_progress"
                // A turn ending is when a pull request appears.
                if (ended) scope.launch { loadMarks(server, force = true, only = setOf(item!!.projectPath)) }
                if (item != null) setItem(key, item.copy(
                    status = s.status, modified = s.modified ?: item.modified, finished = s.finished ?: item.finished,
                ))
                if (s.status != "in_progress") strand(key)
                // Live events reach memory alone; the turn's end re-reads it so a cold open has the reply.
                if (ended && transcripts[key] != null) scope.launch { reload(key) }
            }
            "session_title" -> decodeOrNull<TitleEvent>(payload)?.let { t ->
                val key = SessionKey(server, t.sessionId)
                items[key]?.let { setItem(key, it.copy(title = t.title)) }
            }
            "session_deleted" -> decodeOrNull<DeletedEvent>(payload)?.let { forget(SessionKey(server, it.sessionId)) }
            "bot_spaces_changed" -> scope.launch {
                loadBotSpaces(server)
                loadProjects(server)
            }
            "bots_changed" -> scope.launch { loadBots(server) }
            "routines_changed" -> routinesRevision++
            "library_changed" -> libraryRevision++
            "usage_changed" -> usage[server] = UsageReading.list(payload["usage"])
            "notify_changed" -> NotifyState.decode(payload)?.let { putNotify(server, it) }
            // Any client saved or dropped a draft, the CLI included: the drafts view reads again.
            "drafts_changed" -> draftsRevision++
            // Saved secrets moved on that server, from any client or a card.
            "secrets_changed" -> secretsRevision[server] = (secretsRevision[server] ?: 0) + 1
            "clone_progress" -> decodeOrNull<com.wainhq.wain.model.CloneProgress>(payload)?.let { p ->
                cloneProgress[server] = cloneProgress[server].orEmpty() + (p.slug to p.line)
            }
            "machines_shared" -> decodeOrNull<Sharing>(payload)?.let { share(server, it.machines) }
            "cloud_task_step" -> decodeOrNull<com.wainhq.wain.model.CloudStepEvent>(payload)?.let { cloud.heard(it) }
            "agent_sign_in" -> decodeOrNull<com.wainhq.wain.model.SignInEnded>(payload)?.let { signInEnded(it) }
            "session_created", "session_changed" -> decodeOrNull<SessionItem>(payload)?.let { item ->
                SessionKey(server, item.sessionId).let { announced[it] = (announced[it] ?: 0) + 1 }
                dropStalePick(SessionKey(server, item.sessionId), item)
                val liveKey = SessionKey(server, item.sessionId)
                if (items[liveKey]?.dismissedPrs != item.dismissedPrs) {
                    dismissalEpoch += 1
                    dismissalEpochs[liveKey] = dismissalEpoch
                }
                setItem(liveKey, item.overlayingHeld(allHeld))
                scope.launch { loadMarks(server, force = false, only = setOf(item.projectPath)) }
                // `bots_changed` comes from the CLI alone, and a bot the app made is first seen as its chat.
                if (name == "session_created" && bots[server].orEmpty().none { it.path == item.cwd }) scope.launch { loadBots(server) }
            }
        }
    }

    /** An id the index does not name re-reads it, once per burst: what is left for a server from before `session_created`. */
    private fun notice(key: SessionKey) {
        if (items[key] != null || key.server in reading) return
        reading += key.server
        scope.launch {
            loadIndex(key.server)
            reading -= key.server
            loadMarks(key.server, force = false)
        }
    }

    private fun apply(key: SessionKey, e: AgentEvent) {
        notice(key)
        // Compact-first (#515): walk a send of the reader's own through its
        // compaction. The watch is marked only around that send, so a timer
        // compaction nobody waits on never enters here.
        compactSends[key]?.let { watched ->
            val (next, announcement) = CompactSend.step(watched, e.payload, System.currentTimeMillis())
            if (announcement != null) {
                compactAnnouncementId += 1
                compactAnnouncement = compactAnnouncementId to announcement.announcement
            }
            if (next != null) {
                compactSends[key] = next
                next.phase?.let { compactPhases[key] = it }
            } else {
                compactSends.remove(key)
                compactPhases.remove(key)
            }
        }
        when (val p = e.payload) {
            is Payload.PermissionRequested, is Payload.QuestionsAsked ->
                if (asks[key].orEmpty().none { it.payload.askId == p.askId }) asks[key] = asks[key].orEmpty() + e
            is Payload.PermissionDecided -> retire(key, p.requestId)
            // A task's ask of its bot on another machine is that chat's card, never this one's.
            is Payload.SecretRequested ->
                if (!p.request.bot && asks[key].orEmpty().none { it.payload.askId == p.askId }) asks[key] = asks[key].orEmpty() + e
            is Payload.SecretAnswered -> retire(key, p.answer.requestId)
            is Payload.LoginRequested ->
                if (!p.request.bot && asks[key].orEmpty().none { it.payload.askId == p.askId }) asks[key] = asks[key].orEmpty() + e
            is Payload.LoginAnswered -> retire(key, p.answer.requestId)
            is Payload.BackgroundTasks -> {
                tasks[key] = p.tasks
                serving.remove(key)
                if (p.tasks.isEmpty() && items[key]?.busy != true) strand(key)
            }
            is Payload.UserMessage -> queued[key]?.let { q -> queued[key] = q.filter { it.text != p.text } }
            // A move made anywhere, even where its `session_changed` was missed: logged, so a catch-up carries it too.
            is Payload.AgentSwitched -> {
                items[key]?.let { if (it.harness != p.to) setItem(key, it.copy(harness = p.to)) }
                if (botState.unsent[key]?.harness == p.to) botState.unsent.remove(key)
            }
            else -> {}
        }
        if (!e.payload.isTransient) transcripts[key]?.let { transcripts[key] = it.plus(e) }
    }

    /**
     * A pick naming the agent a task already runs is spent: kept, a missed `agent_switched` would
     * move the task back unasked. A bot chat's keeps a model the sheet changed. Store.swift's.
     */
    private fun dropStalePick(key: SessionKey, item: SessionItem) {
        val p = botState.unsent[key] ?: return
        if (p.harness == item.harness && (bot(key) == null || p.model == item.model)) botState.unsent.remove(key)
    }

    /** Drops a session's cards once nothing could answer them: no turn running and no task left — the server's own rule. */
    private fun strand(key: SessionKey) {
        if (items[key]?.busy == true || !tasks[key].isNullOrEmpty()) return
        // A secret or login card stays: its answer is a fresh prompt, not the child's.
        val kept = asks[key].orEmpty().filter { it.payload is Payload.SecretRequested || it.payload is Payload.LoginRequested }
        if (kept.isEmpty()) asks.remove(key) else asks[key] = kept
    }

    /** `/file`'s URL for a path on a server, without the token: images send it as a header. */
    fun fileUrl(server: String, path: String, withToken: Boolean = false): String? {
        val c = connections[server] ?: return null
        val base = c.httpBase ?: return null
        val enc = { s: String -> URLEncoder.encode(s, "UTF-8").replace("+", "%20") }
        val p = path.removePrefix("file://")
        return buildString {
            append("$base/file?")
            if (withToken) append("token=${enc(c.token)}&")
            append("path=${enc(p)}")
            c.via?.let { append("&via=${enc(it)}") }
        }
    }

    companion object {
        /** How long a server may stay down before a session on it says so. */
        const val LOST_AFTER_MS = 10_000L
        private val copyIdsSerializer = MapSerializer(String.serializer(), String.serializer())
    }
}

@Serializable
data class CachedList(val items: List<SessionItem>, val projects: List<Project>, val bots: List<Bot>)

/** Files under the cache dir, which the system may clear: everything here is read again from its server. */
class Cache(private val root: File) {
    private fun folder(server: String) = File(root, server)

    fun forget(server: String) {
        folder(server).deleteRecursively()
    }

    fun readList(server: String): CachedList? =
        runCatching { wireJson.decodeFromString(CachedList.serializer(), File(folder(server), "list.json").readText()) }.getOrNull()

    fun writeList(server: String, list: CachedList) = write(File(folder(server), "list.json"), wireJson.encodeToString(CachedList.serializer(), list))

    /** The id is the server's to pick, so it is encoded down to one name that cannot leave the folder. */
    private fun transcriptFile(key: SessionKey) = File(folder(key.server), "t-" + URLEncoder.encode(key.id, "UTF-8") + ".json")

    fun readTranscript(key: SessionKey): JsonElement? =
        runCatching { wireJson.parseToJsonElement(transcriptFile(key).readText()) }.getOrNull()?.takeUnless { it is JsonNull }

    fun writeTranscript(key: SessionKey, raw: String) = write(transcriptFile(key), raw)

    /** A page's last read across every server, by page name: the pull requests and issues lists. */
    fun readPage(name: String): String? = runCatching { File(root, "page-$name.json").readText() }.getOrNull()

    fun writePage(name: String, text: String) = write(File(root, "page-$name.json"), text)

    private fun write(file: File, text: String) {
        runCatching {
            file.parentFile?.mkdirs()
            val tmp = File(file.parentFile, file.name + ".tmp")
            tmp.writeText(text)
            tmp.renameTo(file)
        }
    }
}
