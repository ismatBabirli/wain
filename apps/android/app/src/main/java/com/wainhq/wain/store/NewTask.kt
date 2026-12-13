package com.wainhq.wain.store

import android.content.Context
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.wainhq.wain.model.AgentAvailability
import com.wainhq.wain.model.BoatRow
import com.wainhq.wain.model.CloudOrg
import com.wainhq.wain.model.CloudRow
import com.wainhq.wain.model.CloudState
import com.wainhq.wain.model.CloudText
import com.wainhq.wain.model.githubSlug
import com.wainhq.wain.model.Model
import com.wainhq.wain.model.CloneOffer
import com.wainhq.wain.model.Picks
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.ui.sentence
import com.wainhq.wain.wire.CodexApprovalOptions
import com.wainhq.wain.wire.Bot
import com.wainhq.wain.wire.Project
import com.wainhq.wain.wire.SessionItem
import com.wainhq.wain.wire.WainError
import com.wainhq.wain.wire.decodeList
import com.wainhq.wain.wire.decodeOrNull
import com.wainhq.wain.wire.get
import com.wainhq.wain.wire.jsonOf
import com.wainhq.wain.wire.sentFrom
import com.wainhq.wain.wire.wireJson
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch
import kotlinx.serialization.builtins.MapSerializer
import kotlinx.serialization.builtins.serializer
import java.io.File
import java.time.Instant
import java.util.UUID

/** The new task's draft: one for the app, so a closed sheet keeps what was written. */
val NEW_SESSION = SessionKey("", "new")

/** One entry in the project menu; [path] is set only where the server holds two projects of this name. */
data class ProjectChoice(val name: String, val path: String?) {
    val label: String get() = path?.let { "$name — ${File(it).parentFile?.name.orEmpty()}" } ?: name
}

/** The model a task was last started on with `harness` here, else its default: where a task's agent pick starts. */
fun rememberedModel(context: Context, harness: String): String {
    val saved = context.getSharedPreferences("new", Context.MODE_PRIVATE).getString("models", null)
    val picks = saved?.let { runCatching { wireJson.decodeFromString(MapSerializer(String.serializer(), String.serializer()), it) }.getOrNull() }
    return picks?.get(harness) ?: Picks.defaultModel[harness].orEmpty()
}

/**
 * The new task's picks and the send that starts a task on them: the desktop composer's rules
 * (`Picks`), cut to what the phone offers — machine, project, worktree, agent, model, effort,
 * fast mode and stance. The last picks are the defaults next time. iOS's NewTask.swift.
 */
class NewTask(private val store: Store, context: Context) {
    private val prefs = context.getSharedPreferences("new", Context.MODE_PRIVATE)
    // Above every pick read through `readMap`: declared below them it was still null then, and each read came back empty.
    private val mapSerializer = MapSerializer(String.serializer(), String.serializer())

    /** A project by name, so one repo checked out on two machines is one pick. */
    var projectName by mutableStateOf(prefs.getString("project", null))
        private set
    /** One of two same-named projects on a machine, by path; null where the name is enough. */
    var projectPath by mutableStateOf<String?>(null)
        private set
    /** The machine picked; null or one not connected takes the first holding the last project. */
    var pickedServer by mutableStateOf(prefs.getString("server", null))
        private set
    var harness by mutableStateOf(prefs.getString("harness", null) ?: "claude_code")
        private set
    var stance by mutableStateOf(prefs.getString("stance", null) ?: "auto")
        private set
    var fast by mutableStateOf(prefs.getBoolean("fast", false))
        private set
    var worktree by mutableStateOf(prefs.getBoolean("worktree", false))
        private set
    private var modelPicks by mutableStateOf(readMap("models"))
    private var effortPicks by mutableStateOf(readMap("efforts"))
    var modelId by mutableStateOf("")
        private set
    private val agents = mutableStateMapOf<String, List<AgentAvailability>>()
    private val models = mutableStateMapOf<String, List<Model>>()
    /** Lists that failed to read: not cached, so asking again retries, and no longer holding Start. */
    private val modelsFailed = mutableStateMapOf<String, Boolean>()
    /** Machines whose agents could not be read; the next load asks again. */
    private val agentsFailed = mutableStateMapOf<String, Boolean>()
    var sending by mutableStateOf(false)
        private set
    /** Why the last start or save failed, said over the field. */
    var failure by mutableStateOf<String?>(null)
    /**
     * A bot with no chat yet: the send goes to its folder, which is what starts the chat.
     * Any other machine or project pick leaves it.
     */
    var bot by mutableStateOf<Pair<String, Bot>?>(null)
        private set

    var text: String
        get() = store.drafts[NEW_SESSION].orEmpty()
        set(v) { if (v.isEmpty()) store.drafts.remove(NEW_SESSION) else store.drafts[NEW_SESSION] = v }
    val hasText: Boolean get() = text.isNotBlank()

    /** Machines to start on; a Cloud task's own machine is never one. */
    val connected get() = store.live.filter { store.serverState[it.id] == ConnState.Connected && it.cloud == null }
    /** Paired machines that are down: the menu greys them rather than dropping them (#340). */
    val offline get() = store.live.filter { store.serverState[it.id] != ConnState.Connected && it.cloud == null }

    /** Wain Cloud picked as the machine (#256): the task gets a machine of its own. */
    var cloud by mutableStateOf(prefs.getBoolean("cloud", false))
        private set
    /** The repo a Cloud task clones, `owner/name`. */
    var cloudRepo by mutableStateOf(prefs.getString("cloudRepo", null))
        private set
    /** Your Boat picked rather than Wain Cloud (#260); read only while [cloud] is. */
    var boat by mutableStateOf(prefs.getBoolean("boat", false))
        private set
    /** The size picked here; null runs the one picked last anywhere, else the default. */
    var cloudSize by mutableStateOf<String?>(null)
    /** Who pays, where two orgs hold the repo. The server remembers it once a start uses it. */
    var cloudOrg by mutableStateOf<String?>(null)

    /**
     * Cloud is the pick, the account's server is up to place it, and its row shows: an account
     * Cloud isn't open to, or in no org, keeps no Cloud pick from before.
     */
    val onCloud: Boolean
        get() {
            val id = store.cloud.server ?: return false
            // Your Boat stands while its connection does, whatever the repo: going by the repo's
            // answer would move `cloudAsk`, which asks again, which could bring it back.
            val boatHeld = store.cloud.boat?.boat != null && store.cloud.boat?.available == true
            return cloud && bot == null && store.serverState[id] == ConnState.Connected && cloudRow != null && (!boat || boatHeld)
        }
    /** The task goes to a machine on the reader's own Boat (#260), which Boat bills. */
    val onBoat: Boolean get() = onCloud && boat
    val boatRow: BoatRow? get() = CloudText.boatRow(store.cloud.boat, store.cloud.state)
    /** The repo the machine menu's Cloud row speaks for: Cloud's pick, else the local project's GitHub repo. */
    val cloudAsk: String? get() = if (onCloud) cloudRepo else held.firstOrNull { it.path == cwd }?.let { githubSlug(it.remote) }
    val cloudRow: CloudRow? get() = CloudText.row(store.cloud.state, cloudOrg)
    /** A payer and its remembered picks belong to the repo named in the state reply. */
    val cloudStateForRepo: CloudState?
        get() {
            val repo = cloudRepo ?: return null
            return store.cloud.state?.takeIf { it.repo?.slug.equals(repo, ignoreCase = true) }
        }
    val size: String?
        get() {
            val s = store.cloud.state
            if (onBoat) {
                val sizes = boatRow?.sizes.orEmpty()
                return cloudSize?.takeIf { it in sizes } ?: CloudText.boatSize(s, sizes)
            }
            return cloudSize ?: s?.lastSize ?: s?.defaultSize
        }
    /** Who pays on Cloud; on a Boat, which bills nobody, the org whose GitHub access clones the repo. */
    val payer: CloudOrg? get() = if (onBoat) boatRow?.org else cloudStateForRepo?.let { CloudText.payer(it, cloudOrg) }
    /** Two orgs hold the repo and neither is picked or remembered. */
    val asksPayer: Boolean get() = !onBoat && cloudStateForRepo?.let { CloudText.asksPayer(it, cloudOrg) } == true

    /** Picks Cloud, carrying the local project's repo over where it has one on GitHub. */
    fun pickCloud() = pickCloud(toBoat = false)

    /** Picks Your Boat (#260) the same way. */
    fun pickBoat() = pickCloud(toBoat = true)

    private fun pickCloud(toBoat: Boolean) {
        if (!cloud) cloudAsk?.let { pickCloudRepo(it) }
        // Sizes differ between the two: a Boat may not offer what was picked on Cloud.
        if (boat != toBoat) cloudSize = null
        bot = null
        cloud = true
        boat = toBoat
        failure = null
        prefs.edit().putBoolean("cloud", true).putBoolean("boat", toBoat).apply()
    }

    fun pickCloudRepo(slug: String) {
        if (slug != cloudRepo) cloudOrg = null
        cloudRepo = slug
        failure = null
        prefs.edit().putString("cloudRepo", slug).apply()
    }

    private fun leaveCloud() {
        cloud = false
        prefs.edit().putBoolean("cloud", false).apply()
    }

    /** The server comes first and the project is picked from what it holds, so a machine with nothing attached is still a place to start. */
    val server: String?
        get() {
            val c = connected
            // A bot's folder is on its own machine: down, there is nowhere to send, never another machine.
            bot?.let { (s, _) -> return s.takeIf { id -> c.any { it.id == id } } }
            // The account's server places a Cloud task, and its agents and models stand in for the machine's.
            if (onCloud) return store.cloud.server
            // So is an open draft's folder: its path names a checkout on the machine it was saved on.
            if (draftFolder != null) draftId?.let { (s, _) -> return s.takeIf { id -> c.any { it.id == id } } }
            return c.firstOrNull { it.id == pickedServer }?.id
                ?: c.firstOrNull { s -> store.projects[s.id].orEmpty().any { it.name == projectName } }?.id
                ?: c.firstOrNull()?.id
        }

    private val held: List<Project> get() = server?.let { store.projects[it] }.orEmpty()

    /** The picked server's projects by name, newest pick first. */
    val projectNames: List<String> get() = held.sortedByDescending { it.lastSelected }.map { it.name }.distinct()

    /** The picked project where this server has it, else the one picked last here. */
    val project: String? get() = bot?.second?.name ?: projectName?.takeIf { it in projectNames } ?: projectNames.firstOrNull()

    val cwd: String?
        get() {
            bot?.let { return it.second.path }
            // An open draft starts where it was saved, never in another repo that happens to share its name.
            if (draftId != null) draftFolder?.let { return it }
            val named = held.filter { it.name == project }
            return named.firstOrNull { it.path == projectPath }?.path ?: named.firstOrNull()?.path
        }

    /** The project menu: a name per repo, split by folder where the server holds two of that name. */
    val projectChoices: List<ProjectChoice>
        get() = projectNames.flatMap { name ->
            val paths = held.filter { it.name == name }.map { it.path }
            if (paths.size > 1) paths.map { ProjectChoice(name, it) } else listOf(ProjectChoice(name, null))
        }

    val projectChoice: ProjectChoice?
        get() = projectChoices.firstOrNull { it.name == project && it.path == cwd } ?: projectChoices.firstOrNull { it.name == project && it.path == null }

    private val modelsKey get() = "${server.orEmpty()}|$harness"
    val list: List<Model> get() = models[modelsKey].orEmpty()
    val model: Model? get() = list.firstOrNull { it.id == modelId }
    val effort: String? get() = model?.let { Picks.usableEffort(it, effortPicks[modelId]) } ?: effortPicks[modelId]
    val available: List<AgentAvailability>
        get() = if (onCloud) {
            // A Cloud machine has every agent Wain supports installed.
            Picks.agentLabels.entries.sortedBy { it.value }.map { AgentAvailability(it.key, true, it.value) }
        } else server?.let { agents[it] }.orEmpty()
    private val agent get() = available.firstOrNull { it.harness == harness }
    var codexStance by mutableStateOf("approveForMe")
        private set
    var codexOptions by mutableStateOf<CodexApprovalOptions?>(null)
        private set

    val selectedStance: String get() = if (harness == "codex") codexStance else Picks.stanceFor(harness, stance)

    suspend fun checkCodexPermissions() {
        codexOptions = null
        if (harness != "codex") return
        val host = server ?: return
        val folder = cwd ?: return
        val options = store.codexApprovalOptions(host, folder)
        if (server == host && cwd == folder) codexOptions = options
    }


    val ready: Boolean
        get() {
            // An unread availability lets Start stand: `send_msg` refuses a missing agent itself, in words.
            val agentOk = agent?.available == true || server?.let { agentsFailed[it] } == true
            val modelsOk = models[modelsKey] != null || modelsFailed[modelsKey] == true
            if (onCloud) {
                val greyed = if (onBoat) boatRow?.greyed else cloudRow?.greyed
                return !sending && hasText && cloudStateForRepo != null && size != null && greyed == false && modelsOk
            }
            return !sending && hasText && (cwd != null || clone != null && bot == null) && agentOk && modelsOk
        }

    /** Run by a bot: it starts in the bot's own folder, so a clone picked before is dropped. */
    fun aim(at: Bot, on: String) {
        clone = null
        leaveCloud()
        bot = on to at
    }

    /**
     * A project another machine holds and this one lacks, picked to clone: Start clones it onto
     * the picked machine first, then runs there. Any other machine or project pick drops it.
     */
    var clone by mutableStateOf<CloneOffer?>(null)
        private set

    fun pickClone(offer: CloneOffer) {
        leavePlace()
        clone = offer
    }

    /** The worktree's base the reader picked ("Start from"); null is the default branch, fetched fresh. */
    var worktreeBase by mutableStateOf<String?>(null)

    /** The base a worktree starts from: Start from's pick, else an opened draft's `--base`. */
    val base: String? get() = worktreeBase ?: draftBase

    /** The clone's latest progress line while Clone and start runs it. */
    val cloneLine: String? get() = clone?.let { c -> server?.let { store.cloneProgress[it]?.get(c.slug) } }

    /** Run by Me: off the bot, staying on its machine. */
    fun runByMe() { bot?.let { pickServer(it.first) } }

    /** The saved draft the dock holds, by server and id: dropped once its text goes somewhere else. */
    var draftId by mutableStateOf<Pair<String, String>?>(null)
        private set
    /** The open draft's own folder and `--base`, kept exactly until another pick moves them. */
    private var draftFolder by mutableStateOf<String?>(null)
    private var draftBase by mutableStateOf<String?>(null)

    /** The dock's words were discarded: the draft they came from stays saved, and nothing here drops it later. */
    fun forgetDraft() {
        draftId = null
        leavePlace()
    }

    /** Another machine or project was picked: the draft's folder and its `--base` belong to where it was saved, not there. */
    private fun leavePlace() {
        draftFolder = null
        draftBase = null
        clone = null
        worktreeBase = null
    }

    /** Fills the dock from a saved draft, on its own picks. iOS's `NewTask.open`. */
    fun open(draft: DraftItem, on: String) {
        bot = null
        leaveCloud()
        // A Start from picked for another task never overrides the draft's own base.
        worktreeBase = null
        text = draft.prompt
        draftId = on to draft.id
        draft.project?.let { projectName = it }
        projectPath = draft.projectPath
        draftFolder = draft.projectPath
        draftBase = draft.base
        pickedServer = on
        draft.harness?.let { harness = it }
        draft.model?.let { m ->
            pickModel(m)
            draft.effort?.let { pickEffort(it) }
        }
        draft.permissionMode?.let { stance = it }
        draft.fast?.let { fast = it }
        draft.useWorktree?.let { worktree = it }
    }

    /**
     * The draft a start or save began from goes once its text has gone somewhere else — that one,
     * taken before the request, never whichever is open by the time it answers.
     */
    private suspend fun dropDraft(d: Pair<String, String>?) {
        d ?: return
        if (draftId == d) forgetDraft()
        runCatching { store.call(d.first, "delete_draft", jsonOf("id" to d.second)) }
        store.draftsRevision++
    }

    fun pickServer(id: String?) {
        bot = null
        leaveCloud()
        leavePlace()
        pickedServer = id
        projectPath = null
        prefs.edit().putString("server", id).apply()
    }

    fun pick(choice: ProjectChoice) {
        leavePlace()
        // The menu lists the bot's machine's projects, so leaving the bot stays on that machine.
        bot?.let { pickServer(it.first) }
        bot = null
        projectName = choice.name
        projectPath = choice.path
        prefs.edit().putString("project", choice.name).apply()
    }

    /** After an attach, the project just added is the pick. */
    fun pickProject(name: String?) {
        leavePlace()
        projectName = name
        projectPath = null
        prefs.edit().putString("project", name).apply()
    }

    fun pickHarness(h: String) { harness = h; prefs.edit().putString("harness", h).apply() }
    fun pickStance(mode: String) {
        if (harness == "codex") codexStance = mode
        else {
            stance = mode
            prefs.edit().putString("stance", mode).apply()
        }
    }
    fun pickFast(on: Boolean) { fast = on; prefs.edit().putBoolean("fast", on).apply() }
    fun pickWorktree(on: Boolean) { worktree = on; prefs.edit().putBoolean("worktree", on).apply() }

    fun pickModel(id: String) {
        modelId = id
        modelPicks = modelPicks + (harness to id)
        writeMap("models", modelPicks)
    }

    fun pickEffort(level: String) {
        effortPicks = effortPicks + (modelId to level)
        writeMap("efforts", effortPicks)
    }

    /** What the picks need from the machine they point at: its agents and this agent's models, read once per machine and agent. */
    suspend fun load() {
        val server = server ?: return
        if (agents[server] == null) {
            val read = runCatching { decodeList<AgentAvailability>(store.call(server, "agent_availability")) }.getOrNull()
            if (read != null) { agents[server] = read; agentsFailed.remove(server) } else agentsFailed[server] = true
        }
        // A machine without the remembered agent starts on one it has; with only one, no picker shows to fix it.
        // Only while that machine is still the pick: a late answer for another must not move this one's agent.
        val known = agents[server]
        if (server == this.server && !onCloud && known != null && known.none { it.harness == harness && it.available }) {
            known.firstOrNull { it.available }?.let { pickHarness(it.harness) }
        }
        // Taken before the read: the picks can move to another machine while it is out.
        val harness = harness
        val key = "$server|$harness"
        if (models[key] == null) {
            runCatching { decodeList<Model>(store.call(server, "list_models", jsonOf("harness" to harness))) }
                .onSuccess { models[key] = it; modelsFailed.remove(key) }
                .onFailure { modelsFailed[key] = true }
        }
        // At once on the list landing: the old agent's model must never go out under the new agent's name.
        if (key == modelsKey) modelId = Picks.usableModel(list, modelPicks[harness] ?: Picks.defaultModel[harness].orEmpty(), harness)
    }

    /** The argument set `useSessions.ts` sends for a new session, stance and fast narrowed to what this agent and model honour. */
    suspend fun start(): SessionKey? {
        val server = server ?: return null
        if (!ready) return null
        sending = true
        failure = null
        // Every pick is taken now: a clone can run for minutes, and the reader may move the
        // sheet's picks meanwhile. The task starts as it was asked, in the clone's own checkout.
        val c = clone
        val aimed = bot != null
        val sent = text
        val opened = draftId
        val review = if (harness == "codex" && !aimed) selectedStance == "approveForMe" else null
        val args = arrayOf(
            "prompt" to sent,
            "attachmentPaths" to emptyList<String>(),
            "harness" to harness,
            "model" to modelId,
            "effort" to effort,
            "permissionMode" to Picks.stanceFor(harness, if (aimed) stance else selectedStance),
            "codexAutoReview" to review,
            "fast" to (fast && Picks.offersFast(harness, model)),
            "branch" to null,
            "useWorktree" to (worktree && !aimed),
            "worktreeName" to null,
            // Start from, or a draft's `--base`, resolved by the server as `wain session new --base` does.
            "baseRef" to (if (worktree && !aimed) base else null),
            "isNewSession" to true,
        )
        val picked = cwd
        val id = UUID.randomUUID().toString().lowercase()
        var step = if (c != null) "clone" else "start"
        return try {
            val cwd = c?.let { cloneOnto(server, it) } ?: picked ?: return null
            step = "start"
            val reply = store.sendNewTask(server, jsonOf("sessionId" to id, "cwd" to cwd, *args, *sentFrom()))
            decodeOrNull<SessionItem>(reply["snapshot"])?.let { store.created(server, it) }
            bot = null
            worktreeBase = null
            dropDraft(opened)
            // Words added while the start was out were never sent, so they stay.
            if (text == sent) text = ""
            SessionKey(server, id)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            failure = "Couldn't $step. " + sentence(e.message ?: "The server didn't answer.")
            null
        } finally {
            sending = false
        }
    }

    /**
     * `clone_github_repo` on `server`, then the clone as the pick: it answers the machine's whole
     * project list, the clone found in it by its slug. Long, since a big repository takes minutes.
     */
    private suspend fun cloneOnto(server: String, c: CloneOffer): String {
        store.cloneProgress[server] = store.cloneProgress[server].orEmpty() - c.slug
        val list = decodeList<Project>(store.call(server, "clone_github_repo", jsonOf("slug" to c.slug), timeoutMs = 1_800_000))
        store.attached(server, list)
        val made = list.firstOrNull { it.remote.equals(c.remote, ignoreCase = true) }
            ?: list.firstOrNull { it.path.trimEnd('/').endsWith("/${c.name}") }
            ?: throw WainError("The clone finished but ${c.name} isn't among this machine's projects.")
        // The sheet shows the clone as the project, unless the reader has picked elsewhere meanwhile.
        if (clone == c) pick(ProjectChoice(made.name, made.path))
        return made.path
    }

    /**
     * Hands a Cloud task to the store, which places its machine and sends there, answering its id.
     * The task opens at once on its steps; the words leave this draft, kept on the start until they go.
     */
    suspend fun startCloud(): String? {
        val server = server ?: return null
        val repo = cloudRepo ?: return null
        val size = size ?: return null
        if (!ready || !onCloud) return null
        val start = CloudStart(
            UUID.randomUUID().toString().lowercase(), server, repo, payer?.id, size, text, harness, arrayOf(
                "harness" to harness,
                "model" to modelId,
                "effort" to effort,
                "permissionMode" to Picks.stanceFor(harness, selectedStance),
                "codexAutoReview" to if (harness == "codex") (selectedStance == "approveForMe") else null,
                "fast" to (fast && Picks.offersFast(harness, model)),
            ),
            host = if (onBoat) "boat" else null,
        )
        store.cloud.begin(start)
        store.scope.launch { store.runCloudStart(start) }
        val opened = draftId
        text = ""
        dropDraft(opened)
        return start.id
    }

    /** Saves the text as a draft in Wain's sidebar, on these picks, and clears it. */
    suspend fun saveDraft(): Boolean {
        if (sending || onCloud) return false
        val server = server
        val cwd = cwd
        if (server == null || cwd == null || !hasText) {
            failure = "Pick a project first."
            return false
        }
        sending = true
        val saved = text
        val opened = draftId
        return try {
            store.call(server, "create_draft", jsonOf("draft" to jsonOf(
                "id" to UUID.randomUUID().toString().lowercase(),
                "prompt" to saved,
                "created" to Instant.now().toString(),
                "projectPath" to cwd,
                "harness" to harness,
                "model" to modelId,
                "effort" to effort,
                "permissionMode" to Picks.stanceFor(harness, stance),
                "fast" to (fast && Picks.offersFast(harness, model)),
                "useWorktree" to worktree,
                "base" to base,
            )))
            dropDraft(opened)
            store.draftsRevision++
            if (text == saved) text = ""
            true
        } catch (e: Exception) {
            failure = "Couldn't save the draft. " + sentence(e.message ?: "The server didn't answer.")
            false
        } finally {
            sending = false
        }
    }

    private fun readMap(key: String): Map<String, String> =
        prefs.getString(key, null)?.let { runCatching { wireJson.decodeFromString(mapSerializer, it) }.getOrNull() }.orEmpty()

    private fun writeMap(key: String, value: Map<String, String>) =
        prefs.edit().putString(key, wireJson.encodeToString(mapSerializer, value)).apply()
}

/** A task saved for later, as `drafts.json` holds it: only what a row draws and the dock reopens. */
@kotlinx.serialization.Serializable
data class DraftItem(
    val id: String,
    val prompt: String = "",
    val projectPath: String? = null,
    val created: String? = null,
    val harness: String? = null,
    val model: String? = null,
    val effort: String? = null,
    val permissionMode: String? = null,
    val fast: Boolean? = null,
    val useWorktree: Boolean? = null,
    /** Where the worktree starts: `wain draft new --base`'s branch or ref. */
    val base: String? = null,
) {
    val title: String get() = prompt.lineSequence().firstOrNull { it.isNotBlank() } ?: prompt
    val project: String? get() = projectPath?.trimEnd('/')?.substringAfterLast('/')
}
