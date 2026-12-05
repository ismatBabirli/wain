package com.wainhq.wain.store

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.wainhq.wain.model.CloudMachine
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
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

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
) {
    enum class Step(val wire: String) { Machine("machine"), Clone("clone"), Agent("agent") }
    enum class StepState { Waiting, Running, Done, Failed }

    val title: String = prompt.lineSequence().firstOrNull()?.trim().orEmpty()
    private val steps = mutableStateMapOf<Step, StepState>()
    val took = mutableStateMapOf<Step, Double>()
    private val began = mutableMapOf<Step, Long>()
    var failure by mutableStateOf<String?>(null)
    var placed by mutableStateOf<PlacedCloudTask?>(null)
    var landed by mutableStateOf<SessionKey?>(null)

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
    val starts = mutableStateMapOf<String, CloudStart>()

    internal fun found(id: String?, read: CloudState?) {
        server = id
        state = read
    }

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
        if (read?.signedIn == true) return cloud.found(id, read)
    }
    cloud.found(null, null)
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
    if (serverState[server] == ConnState.Connected) return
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
    template: String? = null, chat: Array<Pair<String, Any?>>? = null, step: (CloudBotStep) -> Unit = {},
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
        val bot = decodeOrNull<Bot>(
            if (template != null) call(target, "create_template_bot", jsonOf("template" to template, "device" to "android"))
            else call(target, "create_bot", jsonOf("name" to name, "avatar" to face, "group" to null)),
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
                "agent" to start.harness, "sessionId" to start.id, "device" to "android",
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
        else {
            val reply: JsonElement = c.call("send_msg", jsonOf(
                "sessionId" to start.id, "prompt" to start.prompt, "attachmentPaths" to emptyList<String>(),
                *start.picks, "cwd" to placed.path, "branch" to null, "useWorktree" to true, "worktreeName" to null,
                "baseRef" to null, "isNewSession" to true, *sentFrom(),
            ), 180_000).ok
            decodeOrNull<SessionItem>(reply["snapshot"])?.let { created(target, it) }
        }
        start.move(CloudStart.Step.Agent, CloudStart.StepState.Done)
        start.landed = SessionKey(target, start.id)
        scope.launch { loadCloudMachines(start.server) }
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        failed(start, e)
    }
}

private fun failed(start: CloudStart, e: Exception) {
    start.move(start.current, CloudStart.StepState.Failed)
    start.failure = start.failure ?: (e.message ?: "The server didn't answer.")
}
