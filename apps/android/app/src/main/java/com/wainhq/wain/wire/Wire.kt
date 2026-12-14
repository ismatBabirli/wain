package com.wainhq.wain.wire

import com.wainhq.wain.model.ChatSetting
import com.wainhq.wain.model.NotifySet
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import java.time.Instant
import java.time.OffsetDateTime
import java.util.concurrent.ConcurrentHashMap

/** The server protocol version this build speaks; `serve.rs`'s `PROTOCOL`. */
const val SERVE_PROTOCOL = 1

private val parsedDates = ConcurrentHashMap<String, Long>()

/** Epoch millis of an RFC3339 stamp, cached: the list re-sorts every session's stamps on each redraw. */
fun parseDate(s: String?): Long? {
    if (s == null) return null
    parsedDates[s]?.let { return it }
    val ms = runCatching { OffsetDateTime.parse(s).toInstant().toEpochMilli() }
        .recoverCatching { Instant.parse(s).toEpochMilli() }.getOrNull() ?: return null
    parsedDates[s] = ms
    return ms
}

/** How long ago, as the sidebar says it: now, 4m, 1h, 3d. */
fun shortAge(ms: Long, now: Long = System.currentTimeMillis()): String {
    val s = (now - ms) / 1000
    return when {
        s < 60 -> "now"
        s < 3600 -> "${s / 60}m"
        s < 86400 -> "${s / 3600}h"
        else -> "${s / 86400}d"
    }
}

/** The server's first frame: what it can do and what it runs. */
@Serializable
data class Welcome(
    val dictation: Boolean? = null,
    val version: String? = null,
    val release: String? = null,
    val dev: Boolean? = null,
    /** A hash of the server's token, so one machine reached two ways is one (`serverId`). */
    val identity: String? = null,
    /** The public address the server currently serves at, where Remote access has attached one (#423). */
    val remoteAddress: String? = null,
    /** Wain.app's own server, not a `wain-serve`. Absent before #137, when `dictation` alone said so. */
    val app: Boolean? = null,
    /** Its sessions' browsers can be watched and driven (#168); absent from a server to update. */
    val liveBrowser: Int? = null,
    /** Its bots can be assigned to a space, absent on older servers. */
    val botSpaces: Int? = null,
    /** `get_integrations` names the Linear workspace and an issue link may open here (#191); absent, links open in the browser. */
    val issueLinks: Int? = null,
    /** `gh` signs in in the desktop app's own dialog (`gh_sign_in_*`, #530), so the Issues tab tells its reader to finish there; absent, it keeps the older copy-the-command fallback. */
    val githubSignIn: Int? = null,
    /** It makes a bot from a template (`create_template_bot`, #192); absent from a server to update. */
    val botTemplates: Int? = null,
    /**
     * It decides every alert and keeps the reader's switches and chats' own settings (#224):
     * `notify_state`, `set_notify_toggles`, `set_chat_notify`, followed on `notify_changed`.
     */
    val alerts: Int? = null,
    /** It holds built-in terminals (`terminal_*`, #270): the session's terminal button shows (#271). */
    val terminals: Int? = null,
    /** The CLI on disk has changed and this process still runs the old binary. */
    val stale: Boolean = false,
) {
    /** The desktop app's server, whose `gh` and keys are the reader's: a `wain-serve` with a model says `dictation` too. */
    val isApp: Boolean get() = app ?: (dictation == true)

    /** Wain on a Mac, whose server follows the app's own updates. */
    val macApp: Boolean get() = isApp && release == null && dev != true
}

@Serializable
data class Need(val text: String, val at: String)

/** A restart's cut on an index entry; only that there was one is read. */
@Serializable
data class Cut(val at: String = "")

@Serializable
data class CodexApproval(
    val review: Boolean? = null,
    val effective: String? = null,
    val reviewing: Boolean = false,
    val reason: String? = null,
    val notice: Boolean = false,
)

@Serializable
data class CodexApprovalOptions(
    val effective: String? = null,
    val reviewing: Boolean = false,
    val reason: String? = null,
    val autoAllowed: Boolean = false,
    val manualAllowed: Boolean = false,
    val legacyHost: Boolean = false,
) {
    fun allows(mode: String): Boolean = when (mode) {
        "approveForMe" -> reviewing
        "auto" -> effective != null && autoAllowed
        "manual" -> effective != null && manualAllowed
        else -> true
    }

    fun reviewForStart(mode: String, requested: Boolean?): Boolean? {
        val permitted = if (requested == true) effective != null else allows(mode)
        if (!permitted) throw WainError(reason ?: "This host has no confirmed workspace permission mode.")
        return if (legacyHost) null else requested
    }

    companion object {
        fun unavailable(message: String): CodexApprovalOptions {
            val legacy = message == "unknown command codex_approval_options"
            return CodexApprovalOptions(
                effective = if (legacy) "auto" else null,
                reason = if (legacy) "Update Wain on this host to check whether Codex can review approvals." else message,
                autoAllowed = legacy, manualAllowed = legacy, legacyHost = legacy,
            )
        }

        fun keepsLegacyAuto(choice: Boolean?, message: String?): Boolean =
            choice == false && message == "unknown command set_codex_approval"
    }
}

/** One index entry. Fields the phone does not read are left undecoded, so a newer server adding some costs nothing. */
@Serializable
data class SessionItem(
    val sessionId: String,
    val harness: String = "claude_code",
    val cwd: String = "",
    val projectPath: String = "",
    val title: String = "",
    val model: String = "",
    val effort: String? = null,
    val permissionMode: String = "auto",
    val codexApproval: CodexApproval? = null,
    val fast: Boolean? = null,
    val status: String = "idle",
    val modified: String = "",
    val finished: Boolean? = null,
    val archived: Boolean? = null,
    val branch: String? = null,
    val worktreeName: String? = null,
    val worktreeRemoved: Boolean? = null,
    val hidden: Boolean? = null,
    val pinned: Boolean? = null,
    /** Set aside by the reader: started, not wanted now. */
    val aside: Boolean? = null,
    /**
     * Put to sleep by the reader (#396): agent, terminals and the processes it started are stopped,
     * the conversation kept. Absent from an older server, which reads as awake.
     */
    val sleeping: Boolean? = null,
    val parentSessionId: String? = null,
    val created: String? = null,
    val need: Need? = null,
    val adoptedBy: String? = null,
    val routineRun: String? = null,
    /** A lazy fork the CLI has not carried out yet: it has run no turn, so there is nothing to mark unread. */
    val forkFrom: String? = null,
    /** Issues the task was started on or tagged with. */
    val issues: List<IssueLink> = emptyList(),
    /** When the server sends `continue` after a usage limit resets, RFC3339; cleared by any send. */
    val continueAt: String? = null,
    /** The reader cancelled that continue, and may turn it back on until it is due. */
    val continueOff: Boolean? = null,
    /** A server restart cut the turn off, and `continueAt` is its resume rather than a usage limit's. */
    val cut: Cut? = null,
    /** Pull requests the reader put away from this session's view (#376); the branch still carries them. */
    val dismissedPrs: List<DismissedPr> = emptyList(),
) {
    val busy: Boolean get() = status == "in_progress"
    val project: String get() = projectPath.trimEnd('/').substringAfterLast('/')
}

/**
 * One Set aside or Archive held by a server for a session whose own server is
 * down (#1050), as `held_session_flags` spells it. The holder's machine id
 * names its servers in its own listing, a namespace this phone cannot compare
 * against its own ids, so the scope is the session and its generation, read
 * off a paired connection only.
 */
@Serializable
data class HeldFlag(
    val machine: String = "",
    val sessionId: String = "",
    val created: String? = null,
    val aside: Boolean? = null,
    val pinned: Boolean? = null,
    val archived: Boolean? = null,
    val removeWorktree: Boolean? = null,
    val end: HeldEnd? = null,
    val at: String = "",
) {
    @Serializable
    data class HeldEnd(val created: String = "", val delete: Boolean = false)

    /** The session generation this flag can change, when the holder knew it. */
    val generation: String? get() = end?.created ?: created
}

/**
 * This row with a queued flag drawn over it, or null where the flag deletes
 * the row. A flag naming no generation settles nothing: only a flag for this
 * generation, or a generationless set-aside, draws.
 */
fun SessionItem.overlayingHeld(flags: List<HeldFlag>): SessionItem? {
    val mine = flags.filter { it.sessionId == sessionId }
    val held = mine.firstOrNull { it.generation == created }
        ?: mine.firstOrNull { it.generation == null && it.archived == null && it.removeWorktree != true }
        ?: return this
    if (held.end?.delete == true) return null
    return copy(
        aside = held.aside ?: aside,
        pinned = held.pinned ?: pinned,
        archived = held.archived ?: archived,
        // Bringing back restarts the reader's clock, which the server does with `modified`.
        modified = if (held.aside == false && held.at > modified) held.at else modified,
    )
}

/** An issue on a session's index entry, the server's `IssueRef`. */
@Serializable
data class IssueLink(val tracker: String = "", val id: String = "", val identifier: String = "", val title: String = "", val url: String = "")

/** A pull request put away from a session's view, the server's `DismissedPr`: matched by URL. */
@Serializable
data class DismissedPr(val url: String = "", val number: Int = 0, val title: String = "")

/**
 * What a sleep or a wake answered (#396). Every field defaulted: the item is the row's next
 * reading either way, and a server answering less still replaced nothing rather than failing the row.
 */
@Serializable
data class SleepOutcome(
    val sessionId: String = "",
    val sleeping: Boolean? = null,
    /** One line per thing sleep stopped, for the reader to see. */
    val stopped: List<String> = emptyList(),
    /**
     * What stands in sleep's way on an unconfirmed ask (#396): the client explains these and
     * repeats the ask with `blockedToken`, or stops nothing.
     */
    val blocked: List<String> = emptyList(),
    /** The shown blockers' fingerprint: work changed since the ask mismatches. */
    val blockedToken: String = "",
    val item: SessionItem? = null,
)

/** A bot, as `list_bots` answers it. Its chat is any session whose `cwd` is `path`. */
@Serializable
data class Bot(
    val id: String,
    val name: String,
    val path: String,
    val avatar: JsonElement? = null,
    val welcome: String? = null,
    val greeting: List<String>? = null,
    /** Its place in the bot list, set by dragging on the desktop. None on a new bot or an older server. */
    val order: Long? = null,
    val space: String? = null,
    /** When it was made, RFC 3339; New bot's sheet picks the machine of the newest (#202). */
    val created: String? = null,
    /** The template it was made from (#192), absent for a blank bot. */
    val template: String? = null,
    /** Whether it may merge PRs itself (`set_bot_auto_merge`, #295); absent where its agent takes no such permission, or the server is older. */
    val autoMerge: Boolean? = null,
) {
    /** All Spaces includes unassigned bots. A selected space needs an exact match. */
    fun isInSpace(scope: String?): Boolean = scope == null || space == scope
}

/** One branch's pull request, as `pr_marks` answers it. `checksState` is `RUNNING`, `FAILING` or `CLEAR`. */
@Serializable
data class PrMark(
    val number: Int,
    val headRefName: String,
    val isDraft: Boolean = false,
    val state: String,
    val checksState: String = "CLEAR",
    val url: String? = null,
    val mergeable: String? = null,
    val mergeStateStatus: String? = null,
    val reviewDecision: String? = null,
    /** What a row on the pull requests page draws; only where the read asked for it. */
    val listing: PrListing? = null,
)

/** `github.rs`'s `PrListing`. */
@Serializable
data class PrListing(
    val title: String = "",
    val author: String = "",
    val authorAvatar: String? = null,
    val updatedAt: String = "",
    val additions: Int = 0,
    val deletions: Int = 0,
    val commentCount: Int = 0,
    val isCrossRepository: Boolean = false,
    val viewerDidAuthor: Boolean = false,
    val reviewRequested: Boolean = false,
)

@Serializable
data class Project(
    val path: String,
    val name: String,
    /** The reader's group label (#453); null from a server too old to send one. */
    val displayName: String? = null,
    /** Whether the group is collapsed (#453), absent where expanded. */
    val collapsed: Boolean = false,
    /** When the label was last written (#453 review), so an explicit clear
     * outranks a stale sibling label after a reconnect. */
    val labelAt: String? = null,
    /** When [collapsed] was last written, for the same reason. */
    val collapsedAt: String? = null,
    val lastSelected: String = "",
    val remote: String? = null,
    val space: String? = null,
)

/** `browse_folders`'s answer: where the picker stands, the parent it may go up to, and the folders inside. */
@Serializable
data class FolderListing(val path: String, val parent: String? = null, val folders: List<Folder> = emptyList()) {
    @Serializable
    data class Folder(val name: String, val path: String)
}

/** The routine a bot on Cloud skipped, drawn above the notice as its prompt (#258). */
@Serializable
data class RoutineNote(val name: String, val prompt: String)

/** What `share_machines` answers and `machines_shared` carries (#847). */
@Serializable
data class Sharing(val on: Boolean = false, val machines: List<Machine> = emptyList()) {
    @Serializable
    data class Machine(
        val id: String,
        val name: String,
        /** Set where the machine is a Wain Cloud task's own, by its `cloud_machines` id (#256). */
        val cloud: String? = null,
        /** A bot's own Cloud machine (#258) rather than a task's. */
        val bot: Boolean = false,
    )
}

@Serializable
data class StatusEvent(val sessionId: String, val status: String, val modified: String? = null, val finished: Boolean? = null)

@Serializable
data class TitleEvent(val sessionId: String, val title: String)

/** `session_deleted`: another client deleted a session. */
@Serializable
data class DeletedEvent(val sessionId: String)

@Serializable
data class Queued(val id: String, val text: String, val attachmentPaths: List<String> = emptyList())

/** A command `list_slash_commands` answers: the harness's own, the reader's and every plugin's. */
@Serializable
data class SlashCommand(val name: String, val description: String = "", val argumentHint: String = "", val aliases: List<String> = emptyList())

/** One `search_files` match: the path from the project root, split so the row weights the name. */
@Serializable
data class FileMatch(val path: String, val name: String = "", val dir: String = "")

@Serializable
data class QueueChanged(val sessionId: String, val queued: List<Queued> = emptyList())

/** `session_serving`: the ports a session's background shells serve, where that is all its background work is. */
@Serializable
data class ServingEvent(val sessionId: String, val ports: List<Int> = emptyList())

@Serializable
data class BackgroundTask(val taskId: String, val taskType: String? = null, val description: String? = null)

/** A picture on a prompt or a tool result. `path` is the archived copy, read through the server's `/file`. */
@Serializable
data class ImageRef(val path: String? = null, val url: String? = null, val mimeType: String? = null)

@Serializable
data class PermissionOption(val id: String, val label: String, val behavior: String = "allow", val kind: String? = null)

@Serializable
data class PermissionRequest(
    val requestId: String,
    val toolName: String = "",
    val displayName: String? = null,
    val title: String? = null,
    val description: String? = null,
    val input: JsonElement? = null,
    val options: List<PermissionOption> = emptyList(),
)

@Serializable
data class QuestionOption(val label: String, val description: String? = null)

@Serializable
data class Question(
    val question: String,
    val header: String? = null,
    val multiSelect: Boolean = false,
    val options: List<QuestionOption> = emptyList(),
    /** False on pi's select and confirm, which take an offered option or nothing. */
    val freeText: Boolean? = null,
)

@Serializable
data class QuestionsRequest(val requestId: String, val questions: List<Question> = emptyList())

/** The task on another machine a bot's secret card answers: `events.rs`'s `SecretTask`. */
@Serializable
data class SecretTask(
    val sessionId: String,
    val title: String = "",
    val machine: String = "",
    val machineId: String? = null,
    val requestId: String? = null,
)

/**
 * `wain secret request`'s card. `bot` marks the task's own line for an ask its bot's chat on another
 * machine answers; `task` is set on that bot's side. Logged, and closed only by its `secret_answered`.
 */
@Serializable
data class SecretRequest(
    val requestId: String,
    val name: String,
    val label: String? = null,
    val reason: String = "",
    val url: String? = null,
    val savedNames: List<String> = emptyList(),
    val closest: String? = null,
    val bot: Boolean = false,
    val task: SecretTask? = null,
    /** Shared by the names one `wain secret request` asked together, which draw as one card. */
    val group: String? = null,
)

/** How a secret card closed, never the value. `replaced` and `withdrawn` draw nothing: the newer card is the row, or the agent took it back. */
@Serializable
data class SecretAnswer(
    val requestId: String,
    val name: String,
    val outcome: String,
    val kept: Boolean = false,
    val auto: Boolean = false,
    val task: SecretTask? = null,
) {
    val draws: Boolean get() = outcome == "saved" || outcome == "declined" || outcome == "used"
}

/**
 * `wain browser ask`'s card (#168): log in to `site` in the session's own browser on its server, on the
 * tab already there or `url` opened fresh. `bot` and `task` as on a secret's. Closed by its `browser_login_answered`.
 */
@Serializable
data class LoginRequest(
    val requestId: String,
    val what: String,
    val reason: String? = null,
    val site: String,
    val url: String,
    val bot: Boolean = false,
    /** The asker browses in its machine's Wain app (#210), which alone opens it. */
    val app: Boolean = false,
    val task: SecretTask? = null,
)

/** How a login card closed: `done` or `declined` draw a line; `withdrawn` and `replaced` nothing. */
@Serializable
data class LoginAnswer(
    val requestId: String,
    val site: String,
    val outcome: String,
    val task: SecretTask? = null,
) {
    val draws: Boolean get() = outcome == "done" || outcome == "declined"
}

/** What a server restart did to a session (#165), logged once per cut. `at`: when the turn was cut. */
data class RestartCut(val outcome: String, val cause: String, val subagents: Int, val at: String?) {
    /**
     * Its one muted line, the desktop's `restartLine`: a command between backticks is set in mono,
     * and an outcome this build cannot spell draws nothing. The machine goes unnamed, as the chat's
     * header already names it.
     */
    fun line(now: Long = System.currentTimeMillis()): String? = when (outcome) {
        "resumed" -> {
            val stopped = if (subagents == 0) "" else " · $subagents ${if (subagents == 1) "subagent was" else "subagents were"} stopped"
            "Resumed after ${if (cause == "update") "an update" else "a restart"}$stopped"
        }
        "cut_again" -> "Cut off by a restart again. Not resumed, to avoid a loop."
        "stopped" -> when (cause) {
            "quit" -> "Stopped when Wain quit completely."
            "sandbox_stop" -> "Stopped when its sandbox shut down on its timer."
            else -> "Stopped by `wain server stop`."
        }
        "too_old" -> {
            val days = parseDate(at)?.let { ((now - it) / 86_400_000).toInt() } ?: 0
            if (days >= 1) "Not resumed: a restart cut this off $days ${if (days == 1) "day" else "days"} ago."
            else "Not resumed: a restart cut this off over a day ago."
        }
        "crash_loop" -> "Not resumed: the server restarted 3 times in 15 minutes."
        else -> null
    }
}

data class ToolResult(val text: String, val isError: Boolean, val images: List<ImageRef>, val cut: Boolean)

/** Whether a call's `input`, or its result's `structured`, was cut by the server: thin.rs's `CUT` mark. */
fun isCut(value: JsonElement?): Boolean = value["_cut"].bool == true

private fun images(o: JsonObject): List<ImageRef> = decodeList(o["images"])

sealed interface Payload {
    data class TurnCompleted(val failed: Boolean, val finalText: String?) : Payload
    /**
     * `queued` is a prompt typed into a running turn; `kickoff` is Wain's own prompt, drawn as nothing.
     * `routinePrompt` is set on a routine run's report (#258): the prompt the run was given.
     */
    data class UserMessage(
        val text: String, val fromTitle: String?, val fromId: String?, val queued: Boolean,
        val images: List<ImageRef>, val kickoff: Boolean, val fromBot: String?, val routinePrompt: String? = null,
        /// From a routine run's session (`from.routine`), prompt or none.
        val fromRoutine: Boolean = false,
    ) : Payload
    data class AssistantText(val text: String) : Payload
    data class ToolStarted(val callId: String, val name: String, val toolType: String, val input: JsonElement, val title: String?) : Payload
    data class ToolCompleted(val callId: String, val result: ToolResult) : Payload
    data class PermissionRequested(val request: PermissionRequest) : Payload
    data class QuestionsAsked(val request: QuestionsRequest) : Payload
    data class PermissionDecided(val requestId: String) : Payload
    data class SecretRequested(val request: SecretRequest) : Payload
    data class SecretAnswered(val answer: SecretAnswer) : Payload
    data class LoginRequested(val request: LoginRequest) : Payload
    data class LoginAnswered(val answer: LoginAnswer) : Payload
    data class RestartCutLine(val cut: RestartCut) : Payload
    /** A bot set or cleared a chat's own notification setting (#224), logged where the reader asked. */
    data class NotifySetLine(val set: NotifySet) : Payload
    /** A Cloud machine's GitHub access stopped at a renewal (#254), once per reason. */
    data class CloudGitHubLostLine(val lost: CloudGitHubLost) : Payload
    /** A Cloud task's agent was signed in on its machine for its first prompt (#257): the harness alone, never anything of the sign-in. */
    data class AgentSignedIn(val harness: String) : Payload
    data class BackgroundTasks(val tasks: List<BackgroundTask>) : Payload
    /** A subagent or backgrounded shell's lifecycle; which run is on the event's `subagent`. */
    data class SubagentStarted(val agentId: String, val label: String?, val description: String?) : Payload
    data class SubagentProgress(val agentId: String, val description: String?) : Payload
    data class SubagentCompleted(val agentId: String) : Payload
    data class Error(val message: String) : Payload
    /**
     * A compaction finished (#515). `reason` is Wain's own: `idle` for the
     * cache-expiry timer, `before_sending` for compact-first on a cold send;
     * absent on a manual `/compact` and in logs predating it.
     */
    data class ContextCompacted(
        val preTokens: Long?,
        val postTokens: Long?,
        val reason: String?,
        /** A compaction that produced nothing (#532), in the harness's sentence. */
        val error: String? = null,
    ) : Payload {
        val saved: Long? get() = if (preTokens != null && postTokens != null) preTokens - postTokens else null
    }
    /** A sentence for the transcript; on a bot on Cloud, a line its machine posts, with the routine it skipped (#258). */
    data class Notice(val text: String, val routine: RoutineNote? = null) : Payload
    /** `wain session merge-card`'s card in a bot's chat. */
    data class MergeCardPosted(val card: MergeCard) : Payload
    /** `wain session issue-card`'s card in a chat. */
    data class IssueCardPosted(val card: IssueCard) : Payload
    /** The reader handed issue `number` of card `cardId` to the agent: drawn on its tile as started. */
    data class IssueApproved(val cardId: String, val number: Int) : Payload
    /** A task a bot started, which the server logs in the bot's chat. */
    data class TaskStarted(val taskId: String, val title: String?) : Payload
    data class Learned(val commit: String, val files: List<Lesson>) : Payload
    data class LearnedUndone(val commit: String, val path: String) : Payload
    /** An emoji on a message: a bot's on the reader's, or with `byUser` the reader's on the agent's. */
    data class Reaction(val messageId: String, val emoji: String, val byUser: Boolean = false) : Payload
    /** A task moved to another agent (#1417), wherever it was picked. Draws nothing. */
    data class AgentSwitched(val from: String?, val to: String) : Payload
    /** The agent ran a command in a shared terminal (#270): a row that opens it. */
    data class TerminalCommand(val commandId: String, val terminalId: String, val terminal: String, val command: String) : Payload
    data class TerminalCommandEnded(val commandId: String, val exitCode: Int?, val stopped: Boolean, val failed: String? = null) : Payload
    data class Other(val type: String) : Payload

    /** Superseded or running counters the server never logs either. */
    val isTransient: Boolean get() = this is Other && type in setOf("delta", "usage_update", "model_request_started", "repo_changed")

    val askId: String?
        get() = when (this) {
            is PermissionRequested -> request.requestId
            is QuestionsAsked -> request.requestId
            is SecretRequested -> request.requestId
            is LoginRequested -> request.requestId
            else -> null
        }

    companion object {
        /** A payload whose shape moved decodes as `Other` rather than failing the event, and with it its whole list. */
        fun decode(o: JsonObject?): Payload {
            val type = o["type"].str ?: "unknown"
            if (o == null) return Other(type)
            return runCatching { decodeTyped(type, o) }.getOrNull() ?: Other(type)
        }

        private fun decodeTyped(type: String, o: JsonObject): Payload? { return when (type) {
            "turn_completed" -> {
                // A user's Stop ends a turn as `error` too; the desktop's `drawsFailure` rule.
                val stop = o["stopReason"].str ?: ""
                TurnCompleted(o["status"].str == "error" && !stop.startsWith("aborted"), o["finalText"].str)
            }
            "user_message" -> {
                val from = o["from"].obj
                UserMessage(
                    text = o["text"].str ?: return null,
                    fromTitle = from["title"].str, fromId = from["sessionId"].str,
                    queued = o["queued"].bool ?: false, images = images(o),
                    kickoff = o["kickoff"].bool ?: false, fromBot = from["botId"].str,
                    routinePrompt = from["prompt"].str?.takeIf { from["routine"].bool == true },
                    fromRoutine = from["routine"].bool == true,
                )
            }
            "assistant_text" -> AssistantText(o["text"].str ?: return null)
            "tool_call_started" -> ToolStarted(
                callId = o["callId"].str ?: return null, name = o["name"].str ?: return null,
                toolType = o["toolType"].str ?: "other", input = o["input"] ?: JsonNull, title = o["title"].str,
            )
            "tool_call_completed" -> {
                val r = o["result"].obj ?: return null
                ToolCompleted(
                    o["callId"].str ?: return null,
                    ToolResult(r["text"].str ?: "", r["isError"].bool ?: false, images(r), isCut(r["structured"])),
                )
            }
            "permission_requested" -> PermissionRequested(wireJson.decodeFromJsonElement(PermissionRequest.serializer(), o))
            "questions_asked" -> QuestionsAsked(wireJson.decodeFromJsonElement(QuestionsRequest.serializer(), o))
            "permission_decided" -> PermissionDecided(o["requestId"].str ?: return null)
            "secret_requested" -> SecretRequested(wireJson.decodeFromJsonElement(SecretRequest.serializer(), o))
            "secret_answered" -> SecretAnswered(wireJson.decodeFromJsonElement(SecretAnswer.serializer(), o))
            "browser_login_requested" -> LoginRequested(wireJson.decodeFromJsonElement(LoginRequest.serializer(), o))
            "browser_login_answered" -> LoginAnswered(wireJson.decodeFromJsonElement(LoginAnswer.serializer(), o))
            "restart_cut" -> RestartCutLine(
                RestartCut(o["outcome"].str ?: return null, o["cause"].str ?: "restart", o["subagents"].arr.size, o["at"].str),
            )
            "notify_set" -> NotifySetLine(
                NotifySet(
                    o["chat"].str ?: return null, o["name"].str ?: return null, o["mode"].str, o["until"].str,
                    decodeOrNull<ChatSetting>(o["previous"]),
                ),
            )
            "cloud_github_lost" -> CloudGitHubLostLine(decodeOrNull<CloudGitHubLost>(o) ?: return null)
            "agent_signed_in" -> AgentSignedIn(o["harness"].str ?: return null)
            "terminal_command" -> TerminalCommand(
                o["commandId"].str ?: return null, o["terminalId"].str ?: return null, o["terminal"].str ?: "Terminal", o["command"].str ?: return null,
            )
            "terminal_command_ended" -> TerminalCommandEnded(o["commandId"].str ?: return null, o["exitCode"].int, o["stopped"].bool ?: false, o["failed"].str)
            "background_tasks_changed" -> BackgroundTasks(decodeList(o["tasks"]))
            "subagent_started" -> SubagentStarted(o["agentId"].str ?: "", o["label"].str, o["description"].str)
            "subagent_progress" -> SubagentProgress(o["agentId"].str ?: "", o["description"].str)
            "subagent_completed" -> SubagentCompleted(o["agentId"].str ?: "")
            "error" -> Error(o["message"].str ?: return null)
            "notice" -> Notice(o["text"].str ?: return null, decodeOrNull<RoutineNote>(o["routine"]))
            "context_compacted" -> ContextCompacted(o["preTokens"].long, o["postTokens"].long, o["reason"].str, o["error"].str)
            "merge_card" -> MergeCardPosted(wireJson.decodeFromJsonElement(MergeCard.serializer(), o))
            "issue_card" -> IssueCardPosted(wireJson.decodeFromJsonElement(IssueCard.serializer(), o))
            "issue_approved" -> IssueApproved(o["cardId"].str ?: return null, o["number"].int ?: return null)
            "task_started" -> TaskStarted(o["taskId"].str ?: return null, o["title"].str)
            "learned" -> Learned(o["commit"].str ?: return null, decodeList(o["files"]))
            "learned_undone" -> LearnedUndone(o["commit"].str ?: return null, o["path"].str ?: return null)
            "reaction" -> Reaction(o["messageId"].str ?: return null, o["emoji"].str ?: return null, o["byUser"].bool ?: false)
            "agent_switched" -> AgentSwitched(o["from"].str, o["to"].str ?: return null)
            else -> Other(type)
        } }
    }
}

data class AgentEvent(
    val id: String,
    val sessionId: String,
    val ts: String?,
    val harness: String?,
    /** Set on a subagent's own events, which the chat does not draw. */
    val subagent: JsonElement?,
    val payload: Payload,
) {
    /** A card's place in a list: names asked together share their group's, so the card keeps what its rows hold when its first one is answered elsewhere. */
    val slot: String get() = (payload as? Payload.SecretRequested)?.request?.group ?: id

    companion object {
        fun decode(e: JsonElement?): AgentEvent? {
            val o = e.obj ?: return null
            return AgentEvent(
                id = o["id"].str ?: return null,
                sessionId = o["sessionId"].str ?: return null,
                ts = o["ts"].str,
                harness = o["harness"].str,
                subagent = o["subagent"],
                payload = Payload.decode(o["payload"].obj),
            )
        }

        fun list(e: JsonElement?): List<AgentEvent> = e.arr.mapNotNull { decode(it) }
    }
}

data class Snapshot(val events: List<AgentEvent>, val olderBefore: Int?) {
    companion object {
        fun decode(e: JsonElement?): Snapshot? {
            val o = e.obj ?: return null
            return Snapshot(AgentEvent.list(o["events"]), o["olderBefore"].int)
        }
    }
}

/** The answer to `send_msg`: the new index entry only on the send that created it. */
data class SendOutcome(val snapshot: SessionItem?, val queued: Queued?)

/** `reason` is `unlinked`, `no_push`, `app_removed` or `machine_gone`; `message` is the server's own sentence. */
@Serializable
data class CloudGitHubLost(val repo: String = "", val reason: String = "", val message: String)
