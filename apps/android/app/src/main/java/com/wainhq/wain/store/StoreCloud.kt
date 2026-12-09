package com.wainhq.wain.store

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.wainhq.wain.model.AgentSignIn
import com.wainhq.wain.model.BoatState
import com.wainhq.wain.model.CloudAccount
import com.wainhq.wain.model.CloudAccountAnswer
import com.wainhq.wain.model.CloudAccounts
import com.wainhq.wain.model.CloudMachine
import com.wainhq.wain.model.CloudText
import com.wainhq.wain.model.SignInEnded
import com.wainhq.wain.model.SignInStarted
import com.wainhq.wain.model.CloudOrgRepos
import com.wainhq.wain.model.CloudState
import com.wainhq.wain.model.CloudStepEvent
import com.wainhq.wain.model.Picks
import com.wainhq.wain.model.PlacedCloudTask
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.model.CloudBots
import com.wainhq.wain.model.OrgBots
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.wire.Bot
import com.wainhq.wain.wire.BotAvatar

import com.wainhq.wain.wire.SessionItem
import com.wainhq.wain.wire.WainError
import com.wainhq.wain.wire.decodeList
import com.wainhq.wain.wire.decodeOrNull
import com.wainhq.wain.wire.get
import com.wainhq.wain.wire.jsonOf
import com.wainhq.wain.wire.sentFrom
import com.wainhq.wain.wire.str
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable

/**
 * A Cloud task on its way: placed by the account's server, then its first message sent to the
 * new machine through the relay. Steps are the board's three lines. iOS's `CloudStart`.
 */
class CloudStart(
    val id: String,
    val server: String,
    val repo: String,
    val org: String?,
    val size: String,
    val prompt: String,
    val harness: String,
    val picks: Array<Pair<String, Any?>>,
    /** `boat` for a task on the reader's own Boat (#260), null on Wain Cloud. */
    val host: String? = null,
) {
    enum class Step(val wire: String) { Machine("machine"), Clone("clone"), Agent("agent") }
    enum class StepState { Waiting, Running, Done, Failed }
    /** The agent's own sign-in on the machine (#257): the card, a login under way, or × pressed. */
    enum class SignIn { Needed, SigningIn, Declined }

    val title: String = prompt.lineSequence().firstOrNull()?.trim().orEmpty()
    private val steps = mutableStateMapOf<Step, StepState>()
    val took = mutableStateMapOf<Step, Double>()
    private val began = mutableMapOf<Step, Long>()
    var failure by mutableStateOf<String?>(null)
    var placed by mutableStateOf<PlacedCloudTask?>(null)
    var landed by mutableStateOf<SessionKey?>(null)
    /** Set while the message waits on the agent's sign-in; null once it needs none. */
    var signIn by mutableStateOf<SignIn?>(null)
    var signInError by mutableStateOf<String?>(null)

    fun state(step: Step): StepState = steps[step] ?: StepState.Waiting

    fun label(step: Step): String = when (step) {
        Step.Machine -> "Making the machine"
        Step.Clone -> "Cloning $repo"
        Step.Agent -> "Starting ${Picks.agentLabels[harness] ?: harness}"
    }

    fun move(step: Step, to: StepState, nowMs: Long = System.currentTimeMillis()) {
        if (to == StepState.Running && steps[step] != StepState.Running) began[step] = nowMs
        if (to == StepState.Done) began[step]?.let { took[step] = (nowMs - it) / 1000.0 }
        steps[step] = to
    }

    /** A step event from the placing server. Steps it skips are done once a later one runs. */
    fun heard(e: CloudStepEvent) {
        val step = Step.entries.firstOrNull { it.wire == e.step } ?: return
        for (earlier in Step.entries.takeWhile { it != step }) if (state(earlier) != StepState.Done) move(earlier, StepState.Done)
        when (e.state) {
            "running" -> move(step, StepState.Running)
            "done" -> move(step, StepState.Done)
            "failed" -> {
                move(step, StepState.Failed)
                e.message?.let { failure = it }
            }
        }
    }

    /** The step that failed or is running, for a failure the server never named. */
    val current: Step get() = Step.entries.firstOrNull { state(it) != StepState.Done } ?: Step.Agent
}

@Serializable
private data class GithubCard(val owners: List<Owner> = emptyList()) {
    @Serializable
    data class Owner(val id: Long, val state: String)
}

@Serializable
private data class OwnerRepos(val repos: List<Repo> = emptyList()) {
    @Serializable
    data class Repo(val fullName: String)
}

/** What the phone holds of Wain Cloud: which server speaks for the account, its last `cloud_state`, each org's repos, every task's machine, and starts under way. */
class CloudModel {
    /** The server holding a Wain sign-in, found by asking. */
    var server by mutableStateOf<String?>(null)
        private set
    var state by mutableStateOf<CloudState?>(null)
        private set
    var repos by mutableStateOf<List<CloudOrgRepos>>(emptyList())
        private set
    var reposLoading by mutableStateOf(false)
        private set
    val machines = mutableStateMapOf<String, CloudMachine>()
    var machinesRead by mutableLongStateOf(0L)
        private set
    /** "Waking" or "Restoring" while a wake is out, by machine id. */
    val waking = mutableStateMapOf<String, String>()
    val pauses = mutableStateMapOf<String, String>()
    val replies = mutableStateMapOf<SessionKey, CloudReply>()
    val starts = mutableStateMapOf<String, CloudStart>()
    /** Your accounts (#257), the reader's own, read through the account's server. */
    var accounts by mutableStateOf<List<CloudAccount>?>(null)
        private set

    internal fun accountsRead(list: List<CloudAccount>) { accounts = list }

    internal fun put(answer: CloudAccountAnswer) {
        val a = answer.account
        accounts = (accounts ?: listOf(a)).map { if (it.provider == a.provider) a else it }
    }
    /** The reader's own Boat (#260), as the account's server last told it. */
    var boat by mutableStateOf<BoatState?>(null)
        private set
    private var boatRead = 0L

    internal fun found(id: String?, read: CloudState?) {
        server = id
        state = read
        if (id == null) { boat = null; accounts = null }
    }

    /** An answer the server gave: a read, a key saved, a test, a remove. */
    fun heardBoat(next: BoatState?) {
        boat = next
        boatRead = System.currentTimeMillis()
    }

    internal fun boatStale(): Boolean = System.currentTimeMillis() - boatRead > 30_000

    internal fun listed(read: List<CloudMachine>) {
        machines.clear()
        machines.putAll(read.associateBy { it.id })
        machinesRead = System.currentTimeMillis()
    }

    internal fun reposRead(loading: Boolean, list: List<CloudOrgRepos>? = null) {
        reposLoading = loading
        list?.let { repos = it }
    }

    fun begin(start: CloudStart) { starts[start.id] = start }

    fun heard(e: CloudStepEvent) { e.sessionId?.let { starts[it]?.heard(e) } }
}

@Serializable
enum class CloudReplyPhase { Sending, Waking, Dispatching, WakeFailed, SendFailed, Unconfirmed, Sent }
@Serializable
data class CloudReply(
    val id: String,
    val text: String,
    val phase: CloudReplyPhase,
    val didWake: Boolean = false,
    val createdAt: Long? = null,
    val attempted: Boolean? = null,
    val detached: Boolean = false,
    val attachments: List<String> = emptyList(),
)

enum class CloudRecoveryStatus { Queued, Sent, Retryable, Unconfirmed }

/** Paired servers up now: one of them holds the Wain sign-in Cloud runs on. */
val Store.direct: List<Server> get() = live.filter { it.via == null && serverState[it.id] == ConnState.Connected }

/** The Cloud machine a relayed server is, by its `cloud_machines` id, where it is one. */
fun Store.cloudMachine(server: String): String? = servers.firstOrNull { it.id == server }?.cloud

/** Settings → Servers and the Machines sheet: a Cloud task's machine is listed in neither. */
val Store.listedServers: List<Server> get() = servers.filter { it.cloud == null }

/** A Cloud machine is never drawn as offline: paused and saved are normal, and a send wakes it. */
fun Store.offline(server: String): Boolean = server in lost && cloudMachine(server) == null

/**
 * Asks each direct server for `cloud_state` until one is signed in. A server from before Cloud
 * answers `unknown command`, and one whose account Cloud isn't open to answers the site's 404:
 * neither offers Cloud anywhere.
 */
suspend fun Store.refreshCloud(repo: String?) {
    val order = (listOfNotNull(cloud.server) + direct.map { it.id }).distinct()
    for (id in order) {
        val read = runCatching { decodeOrNull<CloudState>(call(id, "cloud_state", jsonOf("repo" to repo), 30_000)) }.getOrNull()
        currentCoroutineContext().ensureActive()
        if (read?.signedIn == true) {
            cloud.found(id, read)
            return loadBoat()
        }
    }
    currentCoroutineContext().ensureActive()
    cloud.found(null, null)
}

/**
 * The reader's own Boat (#260), from `on` or the account's server, at most every 30 seconds unless
 * `fresh`, since a revoked key moves nothing here. A refusal (an older server, Cloud not open to the
 * account) reads as no Boat, so nothing Boat is drawn.
 */
suspend fun Store.loadBoat(on: String? = null, fresh: Boolean = false) {
    val id = on ?: cloud.server ?: return
    if (!fresh && !cloud.boatStale()) return
    cloud.heardBoat(runCatching { decodeOrNull<BoatState>(call(id, "cloud_boat", timeoutMs = 30_000)) }.getOrNull())
}

/** Every org's repos, through each connected owner on its GitHub card. A failed org lists none. */
suspend fun Store.loadCloudRepos() {
    val server = cloud.server ?: return
    val orgs = cloud.state?.orgs ?: return
    if (cloud.reposLoading) return
    cloud.reposRead(true)
    val out = mutableListOf<CloudOrgRepos>()
    try {
        for (org in orgs) {
            val card = runCatching { decodeOrNull<GithubCard>(call(server, "cloud_github", jsonOf("org" to org.id), 30_000)) }.getOrNull() ?: continue
            val slugs = card.owners.filter { it.state == "connected" }.flatMap { owner ->
                runCatching { decodeOrNull<OwnerRepos>(call(server, "cloud_github_repos", jsonOf("org" to org.id, "owner" to owner.id), 30_000)) }
                    .getOrNull()?.repos.orEmpty().map { it.fullName }
            }
            if (slugs.isNotEmpty()) out += CloudOrgRepos(org, slugs.sortedBy { it.lowercase() })
        }
    } finally {
        cloud.reposRead(false, out)
    }
}

/** Every task's machine, from the account's server, or `from`, the server relaying one. */
suspend fun Store.loadCloudMachines(from: String? = null) {
    val server = from ?: cloud.server ?: return
    val read = runCatching { call(server, "cloud_machines", timeoutMs = 30_000) }.getOrNull() ?: return
    cloud.listed(decodeList(read["machines"]))
}

/** GitHub's page to install Wain's app on the repo's owner for `org`. */
suspend fun Store.connectGithubUrl(org: String): String? {
    val server = cloud.server ?: return null
    return (call(server, "cloud_github_connect", jsonOf("org" to org), 30_000)["url"] as? kotlinx.serialization.json.JsonPrimitive)?.content
}

/** A send to a paused or saved Cloud task wakes its machine first, then waits for the relay. */
suspend fun Store.wakeIfCloud(server: String) {
    val machine = cloudMachine(server) ?: return
    if (!cloudNeedsWake(server)) return
    val parent = servers.firstOrNull { it.id == server }?.via?.parent ?: return
    cloud.waking[machine] = if (cloud.machines[machine]?.phase == "saved") "Restoring" else "Waking"
    try {
        call(parent, "wake_cloud_machine", jsonOf("id" to machine), 300_000)
        loadCloudMachines(parent)
    } finally {
        cloud.waking.remove(machine)
    }
    connections[server]?.retryNow()
    waitConnected(server)
}

/** Uses the control plane's phase even when a stale relay still looks connected. */
fun Store.cloudNeedsWake(server: String): Boolean {
    val phase = cloudMachine(server)?.let { cloud.machines[it]?.phase }
    return serverState[server] != ConnState.Connected || phase == "paused" || phase == "saved"
}

/** Changes the shared pause fence on the task server. */
suspend fun Store.pauseCloudTask(key: SessionKey, action: String) {
    val phase = call(key.server, "cloud_task_pause", jsonOf("sessionId" to key.id, "action" to action))["phase"].str
    if (phase == null) cloud.pauses.remove(key.server) else cloud.pauses[key.server] = phase
}

/** Refreshes the meter from Cloud while suspension is being confirmed. */
suspend fun Store.watchCloudPause(key: SessionKey, machine: String, parent: String?) {
    while (true) {
        val connected = serverState[key.server] == ConnState.Connected
        if (cloud.pauses[key.server] == "pausing" || !connected) loadCloudMachines(parent)
        if (cloud.machines[machine]?.phase == "awake" && connected) {
            try {
                val phase = call(key.server, "cloud_task_pause_status", timeoutMs = 3000)["phase"].str
                if (phase == null) cloud.pauses.remove(key.server) else cloud.pauses[key.server] = phase
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {}
        }
        if (cloud.machines[machine]?.phase != "awake") cloud.pauses.remove(key.server)
        delay(2000)
    }
}

/** The step a bot on Cloud's start is on, as New bot's one line names it. */
enum class CloudBotStep { Machine, Copy, Agent }

/** New bot's line for `step`: "Making Designer's machine", then its instructions, then its agent. */
fun cloudBotStepLine(step: CloudBotStep, name: String, harness: String?): String = when (step) {
    CloudBotStep.Machine -> "Making $name's machine"
    CloudBotStep.Copy -> "Copying its instructions and memory"
    CloudBotStep.Agent -> "Starting ${harness?.let { Picks.agentLabels[it] ?: it } ?: "its agent"}"
}

/** A bot made on its own Cloud machine: the relayed server it lives on, the bot, and its chat where one started. */
data class CloudBotMade(val server: String, val bot: Bot, val chat: SessionItem?)

/**
 * A bot on its own Cloud machine (#258): the account's server makes and saves the machine, then
 * the bot is made on it through the relay, from `template` or blank by name and face. A blank
 * bot's chat starts on `chat` (`start_bot`'s picks); a template bot's starts with its first
 * message. A failure once the machine exists deletes it, so a retry makes it again.
 */
suspend fun Store.startCloudBot(
    name: String, avatar: BotAvatar, org: String, size: String,
    template: String? = null, space: String? = null, chat: Array<Pair<String, Any?>>? = null, step: (CloudBotStep) -> Unit = {},
): CloudBotMade {
    val parent = cloud.server ?: throw WainError("No machine is signed in to Wain.")
    val face = jsonOf("shape" to avatar.shape, "hue" to avatar.hue)
    step(CloudBotStep.Machine)
    val reply = call(parent, "start_cloud_bot", jsonOf("name" to name, "avatar" to face, "org" to org, "size" to size, "device" to "android"), 900_000)
    val row = reply["server"].str ?: throw WainError("Cloud didn't say where the bot went.")
    try {
        step(CloudBotStep.Copy)
        val target = relayedId(parent, row)
        loadShared(parent)
        waitConnected(target, 120_000, "Its Cloud machine started but never answered.")
        if (space != null) botSpacesBlocked(target)?.let { throw WainError(it) }
        val bot = decodeOrNull<Bot>(
            if (template != null) call(target, "create_template_bot", jsonOf("template" to template, "device" to "android", "space" to space))
            else call(target, "create_bot", jsonOf("name" to name, "avatar" to face, "space" to space)),
        ) ?: throw WainError("The bot wasn't made.")
        loadBots(target)
        val started = chat?.let {
            step(CloudBotStep.Agent)
            decodeOrNull<SessionItem>(call(target, "start_bot", jsonOf("id" to bot.id, *it))) ?: throw WainError("The bot's chat didn't start.")
        }
        started?.let { created(target, it) }
        return CloudBotMade(target, bot, started)
    } catch (e: Exception) {
        // Its machine goes too; a cancel leaves the scope, so the drop runs on the store's own.
        scope.launch { runCatching { call(parent, "drop_cloud_bot", jsonOf("server" to row)) } }
        throw e
    }
}

/** Settings → Cloud's Bots card for `org`, through the account's server. Null where the site has no bots on Cloud. */
suspend fun Store.orgBots(server: String, org: String): OrgBots? =
    runCatching { decodeOrNull<OrgBots>(call(server, "cloud_org_bots", jsonOf("org" to org), 30_000)) }.getOrNull()

/** Drops the account server's row for a bot whose Cloud machine is already deleted. */
suspend fun Store.removeCloudBot(server: String) {
    val via = servers.firstOrNull { it.id == server }?.via ?: return
    call(via.parent, "drop_cloud_bot", jsonOf("server" to via.machine))
    loadShared(via.parent)
}

/** The bot's own relayed server, by its Cloud machine's id: where its chat lives. */
fun Store.serverOfCloudBot(machine: String): String? = servers.firstOrNull { it.cloudBot && it.cloud == machine }?.id

/** Whether `server` is a bot's own Cloud machine. */
fun Store.isCloudBot(server: String): Boolean = servers.firstOrNull { it.id == server }?.cloudBot == true

/** The org may pay for a bot on Cloud and the account answers sizes: the Cloud choice New bot offers. Null hides it. */
val Store.botCloud: CloudState? get() = cloud.state?.takeIf { CloudBots.shown(it) }

private suspend fun Store.waitConnected(server: String, limitMs: Long = 90_000, failure: String = "Its Cloud machine didn't answer. Try again.") {
    val until = System.currentTimeMillis() + limitMs
    while (serverState[server] != ConnState.Connected) {
        if (System.currentTimeMillis() > until) throw WainError(failure)
        delay(300)
    }
}

/**
 * Places a Cloud task's machine, then sends its first message there through the relay. A retry
 * starts again at the step that failed, so a placed machine is never placed twice.
 */
suspend fun Store.runCloudStart(start: CloudStart) {
    start.failure = null
    if (start.placed == null) {
        start.move(CloudStart.Step.Machine, CloudStart.StepState.Running)
        if (start.state(CloudStart.Step.Clone) == CloudStart.StepState.Failed) start.move(CloudStart.Step.Clone, CloudStart.StepState.Waiting)
        try {
            val reply = call(start.server, "place_cloud_task", jsonOf(
                "repo" to start.repo, "org" to start.org, "size" to start.size, "task" to start.title,
                "agent" to start.harness, "sessionId" to start.id, "device" to "android", "host" to start.host,
            ), 900_000)
            start.placed = decodeOrNull<PlacedCloudTask>(reply) ?: throw WainError("Cloud didn't say where the task went.")
            start.move(CloudStart.Step.Machine, CloudStart.StepState.Done)
            start.move(CloudStart.Step.Clone, CloudStart.StepState.Done)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            return failed(start, e)
        }
    }
    val placed = start.placed ?: return
    start.move(CloudStart.Step.Agent, CloudStart.StepState.Running)
    val target = relayedId(start.server, placed.machine)
    try {
        loadShared(start.server)
        waitConnected(target)
        val c = connections[target] ?: throw WainError("Its Cloud machine didn't answer. Try again.")
        // A reply lost on the way: the session is there already, so the words went.
        val made = runCatching { decodeOrNull<SessionItem>(c.call("get_session_by_id", jsonOf("sessionId" to start.id, "turns" to 0)).ok) }.getOrNull()
        if (made != null) created(target, made)
        else if (signInOf(target, start.harness)?.needed == true) {
            // The agent's own sign-in waits on the reader (#257): the message stays held under the card,
            // rather than the machine refusing the send.
            start.move(CloudStart.Step.Agent, CloudStart.StepState.Done)
            if (start.signIn != CloudStart.SignIn.Declined) start.signIn = CloudStart.SignIn.Needed
            start.signInError = null
            return
        } else {
            val reply = sendNewTask(target, jsonOf(
                "sessionId" to start.id, "prompt" to start.prompt, "attachmentPaths" to emptyList<String>(),
                *start.picks, "cwd" to placed.path, "branch" to null, "useWorktree" to true, "worktreeName" to null,
                "baseRef" to null, "isNewSession" to true, *sentFrom(),
            ), 180_000)
            decodeOrNull<SessionItem>(reply["snapshot"])?.let { created(target, it) }
        }
        start.move(CloudStart.Step.Agent, CloudStart.StepState.Done)
        start.signIn = null
        start.landed = SessionKey(target, start.id)
        scope.launch { loadCloudMachines(start.server) }
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        failed(start, e)
    }
}

// Your accounts (#257): through the server holding the Wain sign-in, sealed by the site; nothing of a key is kept here.

suspend fun Store.loadCloudAccounts(server: String) {
    cloud.accountsRead(decodeOrNull<CloudAccounts>(call(server, "cloud_accounts", timeoutMs = 30_000))?.accounts.orEmpty())
}

/** Adds or replaces a key, which the site makes the way Cloud tasks sign in. */
suspend fun Store.saveCloudKey(server: String, provider: String, key: String) {
    decodeOrNull<CloudAccountAnswer>(call(server, "cloud_account_save", jsonOf("provider" to provider, "key" to key), 30_000))?.let(cloud::put)
}

suspend fun Store.setCloudWay(server: String, provider: String, way: String) {
    decodeOrNull<CloudAccountAnswer>(call(server, "cloud_account_way", jsonOf("provider" to provider, "way" to way), 30_000))?.let(cloud::put)
}

suspend fun Store.removeCloudKey(server: String, provider: String) {
    decodeOrNull<CloudAccountAnswer>(call(server, "cloud_account_remove", jsonOf("provider" to provider), 30_000))?.let(cloud::put)
}

// Agent sign-in (#257)

/** The server a placed start's machine is, reached through the relay. */
fun cloudTarget(start: CloudStart): String? = start.placed?.let { relayedId(start.server, it.machine) }

/** How `harness` signs in on `machine` now, or null where that can't be read: then nothing is asked, and the machine refuses the send itself if it must. */
private suspend fun Store.signInOf(machine: String, harness: String): AgentSignIn? {
    if (CloudText.signInName(harness) == null) return null
    return runCatching { decodeList<AgentSignIn>(call(machine, "cloud_agent_sign_ins", timeoutMs = 30_000)) }.getOrNull()?.firstOrNull { it.harness == harness }
}

/**
 * Sign in with Claude (or ChatGPT): starts the agent's own login on the machine in a private terminal,
 * which opens full screen, and answers Claude's page for the browser. An agent signed in already sends
 * the message. How it ends arrives as `agent_sign_in`.
 */
suspend fun Store.startCloudSignIn(start: CloudStart): String? {
    val machine = cloudTarget(start) ?: return null
    start.signIn = CloudStart.SignIn.SigningIn
    start.signInError = null
    return try {
        val got = decodeOrNull<SignInStarted>(call(machine, "cloud_agent_sign_in", jsonOf("harness" to start.harness, "sessionId" to start.id), 60_000))
        val terminal = got?.terminal
        if (terminal == null) {
            runCloudStart(start)
            return null
        }
        terminals.put(machine, terminal)
        terminals.shown = SessionKey(machine, start.id) to terminal.id
        got?.url
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        start.signIn = CloudStart.SignIn.Needed
        start.signInError = e.message ?: "The server didn't answer."
        null
    }
}

/** The card's ×: no sign-in now. The message keeps waiting; the machine ends a login under way and counts the decline. */
fun Store.declineCloudSignIn(start: CloudStart) {
    start.signIn = CloudStart.SignIn.Declined
    start.signInError = null
    val machine = cloudTarget(start) ?: return
    if (terminals.shown?.first == SessionKey(machine, start.id)) terminals.shown = null
    scope.launch { runCatching { call(machine, "cloud_agent_sign_in_cancel", jsonOf("harness" to start.harness)) } }
}

/** `agent_sign_in` from a machine: signed in sends the held message, anything else puts the card back. */
internal fun Store.signInEnded(e: SignInEnded) {
    val start = cloud.starts[e.sessionId]?.takeIf { it.harness == e.harness } ?: return
    // The server leaves a failed login's terminal up to read why; every other end closes it.
    signInEnded(start, e.state == "signed_in", keepTerminal = e.state == "failed")
}

private fun Store.signInEnded(start: CloudStart, signedIn: Boolean, keepTerminal: Boolean = false) {
    if (start.signIn != CloudStart.SignIn.SigningIn) return
    if (!keepTerminal) cloudTarget(start)?.let { if (terminals.shown?.first == SessionKey(it, start.id)) terminals.shown = null }
    if (signedIn) scope.launch { runCloudStart(start) } else start.signIn = CloudStart.SignIn.Needed
}

/** A connect to `machine`: `agent_sign_in` is never logged, so each start there still signing in asks again. */
internal suspend fun Store.recheckSignIns(machine: String) {
    for (start in cloud.starts.values.toList()) {
        if (start.signIn != CloudStart.SignIn.SigningIn || cloudTarget(start) != machine) continue
        val now = signInOf(machine, start.harness) ?: continue
        if (start.signIn != CloudStart.SignIn.SigningIn) continue
        // Can't tell a failed login from a gone one here; a terminal the server ended closes itself.
        if (now.way != null) signInEnded(start, true) else if (!now.signingIn) signInEnded(start, false, keepTerminal = true)
    }
}

private fun failed(start: CloudStart, e: Exception) {
    start.move(start.current, CloudStart.StepState.Failed)
    start.failure = start.failure ?: (e.message ?: "The server didn't answer.")
}
