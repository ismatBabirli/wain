package com.wainhq.wain.ui

import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.outlined.AccountTree
import androidx.compose.material.icons.outlined.Cloud
import androidx.compose.material.icons.outlined.Memory
import androidx.compose.material.icons.outlined.CreateNewFolder
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.Download
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.ModalBottomSheetProperties
import androidx.compose.material3.RadioButton
import androidx.compose.material3.RadioButtonDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.LocalWindowInfo
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.wainhq.wain.model.BranchList
import com.wainhq.wain.model.Picks
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.model.cloneOffers
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.store.NEW_SESSION
import com.wainhq.wain.store.Analytics
import com.wainhq.wain.store.NewTask
import com.wainhq.wain.store.ProjectChoice
import com.wainhq.wain.model.CloudOrg
import com.wainhq.wain.model.CloudSize
import com.wainhq.wain.model.CloudText
import com.wainhq.wain.store.connectGithubUrl
import com.wainhq.wain.store.loadCloudRepos
import com.wainhq.wain.store.refreshCloud
import com.wainhq.wain.store.shownBots
import com.wainhq.wain.voice.Dictation
import com.wainhq.wain.voice.Dictations
import com.wainhq.wain.voice.typesOnly
import com.wainhq.wain.wire.decodeOrNull
import com.wainhq.wain.wire.jsonOf
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/** The app's one new task, so its picks and its bot aim outlive the sheet. */
val LocalNewTask = compositionLocalOf<NewTask> { error("No NewTask provided") }

/** What the sheet shows: the picks, or one of the pages a pick swaps it to. */
private enum class TaskPage { Main, Project, Agent, Base, Clone, Attach, Models, CloudProject, Payer, Setup }

/**
 * New task, from the FAB or the rail (#35): the prompt and its mic, then Run by, Machine,
 * Project, Worktree (with Start from or Branch under it) and Agent, each asked once. Project and
 * Agent swap the sheet to a page of their own with a back arrow. A project another machine has
 * is picked to clone, and Start clones it onto this machine first. The picks are `NewTask`'s, so
 * they outlive the sheet.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun NewTaskSheet(started: (SessionKey) -> Unit, cloudStarted: (String) -> Unit, fixBoat: () -> Unit, dismiss: () -> Unit) {
    val store = LocalStore.current
    val task = LocalNewTask.current
    val scope = rememberCoroutineScope()
    val haptics = LocalHapticFeedback.current
    var page by remember { mutableStateOf(TaskPage.Main) }
    var branches by remember { mutableStateOf<BranchList?>(null) }
    var branchError by remember { mutableStateOf<String?>(null) }
    val server = task.server
    val cwd = task.cwd
    LaunchedEffect(server, task.harness) { task.load() }
    // The Cloud row speaks for the repo picked, so it is asked again whenever that moves.
    LaunchedEffect(task.cloudAsk) { store.refreshCloud(task.cloudAsk) }
    // "Which organization pays?" opened by Start goes on to start once answered.
    var thenStart by remember { mutableStateOf(false) }
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("cloud", Context.MODE_PRIVATE) }
    fun scopeOf(): BaseNoticeScope? {
        if (!task.onCloud || task.onBoat || task.cloudStateForRepo == null) return null
        val host = task.server ?: return null
        val repo = task.cloudRepo ?: return null
        return BaseNoticeScope(host, repo, task.payer?.id)
    }
    val decisionScope = scopeOf()
    val currentScope by rememberUpdatedState(decisionScope)
    var answer by remember(decisionScope) { mutableStateOf<CloudRepoProjects?>(null) }
    var skippedRepo by remember { mutableStateOf<String?>(null) }
    var setting by remember { mutableStateOf<CloudProjectRef?>(null) }
    var checkingAccess by remember { mutableStateOf(false) }
    var accessRead by remember { mutableIntStateOf(0) }
    val denied = answer?.canPush == false
    val notice = answer?.takeIf { !ProjectText.skipped(prefs, it.repo) && skippedRepo != it.repo }
        ?.let { ProjectText.baseNotice(it, decisionScope?.org) }

    suspend fun refreshDecision(scope: BaseNoticeScope): CloudRepoProjects? {
        val request = ++accessRead
        val read = BaseNotice.read(store, scope)
        if (read != null && request == accessRead && currentScope == scope &&
            (read.canPush != null || answer?.canPush != false)) answer = read
        return read
    }

    // The checkout the branch row speaks for; read again whenever the place moves.
    LaunchedEffect(server, cwd, task.bot, task.clone) {
        branches = null
        branchError = null
        if (server != null && cwd != null && task.bot == null && task.clone == null) {
            branches = runCatching { decodeOrNull<BranchList>(store.call(server, "list_branches", jsonOf("cwd" to cwd))) }.getOrNull()
        }
    }

    // In the store's scope: a clone can outlast the sheet, which may be swiped away meanwhile.
    fun start() {
        if (task.onCloud) {
            if (task.asksPayer) {
                thenStart = true
                page = TaskPage.Payer
                return
            }
            if (checkingAccess || denied) return
            val picked = scopeOf()
            if (picked != null) checkingAccess = true
            scope.launch {
                if (picked != null) {
                    val latest = try {
                        refreshDecision(picked)
                    } finally {
                        checkingAccess = false
                    }
                    if (scopeOf() != picked || page != TaskPage.Main || latest?.canPush == false ||
                        (latest?.canPush == null && currentScope == picked && answer?.canPush == false)) return@launch
                }
                store.scope.launch startTask@{
                    val id = task.startCloud() ?: return@startTask
                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                    dismiss()
                    cloudStarted(id)
                }
            }
            return
        }
        store.scope.launch {
            val key = task.start() ?: return@launch
            haptics.performHapticFeedback(HapticFeedbackType.LongPress)
            dismiss()
            started(key)
        }
    }

    ModalBottomSheet(
        dismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Wain.card,
        shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp),
        // A page takes Back for itself, to step out to the picks.
        properties = ModalBottomSheetProperties(shouldDismissOnBackPress = page == TaskPage.Main),
    ) {
        val view = LocalView.current
        @Suppress("DEPRECATION")
        fun announce(message: String) = view.announceForAccessibility(message)

        LaunchedEffect(denied) {
            if (denied) announce("${ProjectText.PUSH_TITLE}. ${ProjectText.PUSH_MESSAGE}")
        }
        val focused = LocalWindowInfo.current.isWindowFocused
        LaunchedEffect(decisionScope, page == TaskPage.Main, focused, checkingAccess) {
            if (page == TaskPage.Main && !checkingAccess && decisionScope != null) refreshDecision(decisionScope)
        }
        val back = {
            // Leaving who pays without a pick must not start the task on a later pick.
            if (page == TaskPage.Payer) thenStart = false
            page = when (page) { TaskPage.Models -> TaskPage.Agent; TaskPage.Clone, TaskPage.Attach -> TaskPage.Project; else -> TaskPage.Main }
        }
        val pickCloud = {
            task.pickCloud()
            // Two orgs hold the repo: who pays is asked as its own step.
            if (task.cloudStateForRepo?.repo?.orgIds.orEmpty().size > 1) {
                thenStart = false
                page = TaskPage.Payer
            }
        }
        BackHandler(page != TaskPage.Main) { back() }
        when (page) {
            TaskPage.Main -> Picks(task, branches, branchError, { branches = it }, { branchError = it }, { page = it }, pickCloud,
                {
                    // Counted on the press: start() runs again once who pays is picked.
                    if (notice != null && task.onCloud) Analytics.feature("cloud_base_notice_start")
                    start()
                }, fixBoat, dismiss,
                notice = notice, denied = denied, checkingAccess = checkingAccess,
                setUp = {
                    if (decisionScope != null && notice != null && !checkingAccess) {
                        checkingAccess = true
                        scope.launch {
                            Analytics.feature("cloud_base_notice_setup")
                            try {
                                val latest = refreshDecision(decisionScope)
                                if (currentScope != decisionScope || answer?.canPush == false) return@launch
                                val target = if (latest == null) notice else ProjectText.baseNotice(latest, decisionScope.org)
                                if (target == null) return@launch
                                val ref = BaseNotice.open(store, decisionScope, target)
                                if (currentScope == decisionScope && page == TaskPage.Main) {
                                    setting = ref
                                    page = TaskPage.Setup
                                    announce(ProjectText.SETUP_HINT)
                                }
                            } catch (cancelled: CancellationException) {
                                throw cancelled
                            } catch (error: Exception) {
                                refreshDecision(decisionScope)
                                if (currentScope == decisionScope && answer?.canPush != false) {
                                    task.failure = "Couldn't set up the project. " + sentence(error.message ?: "The server didn't answer.")
                                }
                            } finally {
                                checkingAccess = false
                            }
                        }
                    }
                },
                skip = {
                    Analytics.feature("cloud_base_notice_skip")
                    task.cloudRepo?.let {
                        ProjectText.skip(prefs, it)
                        skippedRepo = it
                    }
                })
            TaskPage.Project -> if (task.onCloud) CloudProjectPage(task, back) else ProjectPage(task, back) { page = it }
            TaskPage.CloudProject -> CloudProjectPage(task, back)
            TaskPage.Payer -> PayerPage(task, back) {
                page = TaskPage.Main
                if (thenStart) start()
                thenStart = false
            }
            TaskPage.Agent -> AgentPage(task, back) { page = TaskPage.Models }
            TaskPage.Setup -> setting?.let { ref -> Box(Modifier.fillMaxSize()) { CloudProjectSetup(ref, back) } } ?: LaunchedEffect(Unit) { page = TaskPage.Main }
            TaskPage.Base -> branches?.let { BasePage(task, it, back) } ?: LaunchedEffect(Unit) { page = TaskPage.Main }
            TaskPage.Models -> Pane { ModelLibrary(task.list, task.harness, back) }
            TaskPage.Clone, TaskPage.Attach -> server?.let { s ->
                Pane {
                    AttachProject(s, store.projects[s].orEmpty(), back, enterPath = page == TaskPage.Attach) { list, path ->
                        store.attached(s, list)
                        // The exact path a folder pick returned, else the newest project a clone made.
                        val made = path?.let { p -> list.firstOrNull { it.path == p } } ?: list.maxByOrNull { it.lastSelected }
                        if (made != null) {
                            val split = list.count { it.name == made.name } > 1
                            task.pick(ProjectChoice(made.name, made.path.takeIf { split }))
                        }
                        page = TaskPage.Main
                    }
                }
            } ?: LaunchedEffect(Unit) { page = TaskPage.Main }
        }
    }
}

/** The sheet's own frame for a page that brings its own title. */
@Composable
private fun Pane(content: @Composable () -> Unit) {
    Box(Modifier.fillMaxWidth().imePadding().navigationBarsPadding().padding(bottom = 8.dp)) { content() }
}

@Composable
private fun Picks(
    task: NewTask, branches: BranchList?, branchError: String?, setBranches: (BranchList) -> Unit, setError: (String?) -> Unit,
    open: (TaskPage) -> Unit, pickCloud: () -> Unit, start: () -> Unit, fixBoat: () -> Unit, dismiss: () -> Unit,
    notice: BaseNoticeTarget?, denied: Boolean, checkingAccess: Boolean, setUp: () -> Unit, skip: () -> Unit,
) {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    var runBy by remember { mutableStateOf(false) }
    var machines by remember { mutableStateOf(false) }
    var sizes by remember { mutableStateOf(false) }
    var connecting by remember { mutableStateOf<List<CloudOrg>?>(null) }
    val uri = LocalUriHandler.current
    val server = task.server
    val machine = server?.let { store.name(it) }
    val onCloud = task.onCloud
    val onBoat = task.onBoat
    val row = task.cloudRow
    val boat = task.boatRow
    // At the largest text the rows carry their whole value, as Paper's "largest text" draws them.
    val large = LocalDensity.current.fontScale >= 1.5f
    fun connect(org: CloudOrg) {
        scope.launch {
            runCatching { store.connectGithubUrl(org.id) }
                .onSuccess { url -> url?.let { uri.openUri(it) } }
                .onFailure { task.failure = sentence(it.message ?: "The server didn't answer.") }
        }
    }
    Column(Modifier.fillMaxWidth().imePadding().navigationBarsPadding().verticalScroll(rememberScrollState()).padding(bottom = 16.dp)) {
        Text("New task", Modifier.padding(start = 24.dp, end = 24.dp, top = 4.dp, bottom = 16.dp), style = TitleStyle())
        val (value, setValue) = rememberCaretValue(task.text)
        val edit = { v: TextFieldValue -> setValue(v); if (v.text != task.text) task.text = v.text }
        val dictating = Dictations.state(NEW_SESSION) != Dictation.Idle
        Box(Modifier.padding(horizontal = 16.dp).releaseEndsHold(NEW_SESSION, store)) {
            if (dictating) DictationStrip(NEW_SESSION, task.text)
            else {
                TextField(
                    value, edit, Modifier.fillMaxWidth().heightIn(min = 168.dp),
                    enabled = !checkingAccess,
                    label = { Text("Prompt") },
                    placeholder = { Text("What should it do?", color = Wain.tertiary) },
                    textStyle = Wain.Font.body.copy(lineHeight = 24.sp),
                    colors = TextFieldDefaults.colors(
                        focusedContainerColor = Wain.raised, unfocusedContainerColor = Wain.raised,
                        focusedIndicatorColor = Wain.link, unfocusedIndicatorColor = Wain.secondary,
                        focusedLabelColor = Wain.link, unfocusedLabelColor = Wain.secondary, cursorColor = Wain.text,
                    ),
                )
                if (!store.typesOnly) Box(Modifier.align(Alignment.BottomEnd).padding(12.dp)) { MicButton(NEW_SESSION, 40.dp, Wain.tile) }
            }
        }
        // Under the prompt, over the picks: the picked agent in the picked folder. None while a clone is
        // still to come, nor on Cloud, whose checkout is not that folder.
        if (!dictating && server != null && task.clone == null && !task.onCloud) task.cwd?.let { cwd ->
            Box(Modifier.padding(start = 16.dp, end = 16.dp, top = 8.dp)) {
                AssistMenu(AssistSource(server, cwd, task.harness, files = task.bot == null), value, edit)
            }
        }
        Dictations.notes[NEW_SESSION]?.let { KeptNote(it, NEW_SESSION, Modifier.padding(start = 24.dp, end = 24.dp, top = 8.dp)) }
        Spacer(Modifier.height(12.dp))

        val bots = store.shownBots.filter { (s, _) -> store.serverState[s] == ConnState.Connected }
        Box {
            PickLine({ Glyph24 { botsGlyph(Wain.secondary, false, Wain.card) } }, "Run by", task.bot?.second?.name ?: "Me") { runBy = true }
            DropdownMenu(runBy, { runBy = false }, containerColor = Wain.raised) {
                DropdownMenuItem({ Text("Me", style = Wain.Font.body) }, { task.runByMe(); runBy = false })
                for ((s, bot) in bots) DropdownMenuItem(
                    { Text(bot.name, style = Wain.Font.body) }, { task.aim(bot, s); runBy = false },
                    leadingIcon = { BotFace(bot, 24.dp) },
                )
            }
        }
        // A bot's task runs on the bot's machine, in its folder, with no worktree.
        Box {
            PickLine({ if (onBoat) Glyph24 { boatGlyph(Wain.secondary) } else VectorIcon(if (onCloud) Icons.Outlined.Cloud else Icons.Outlined.Dns) },
                "Machine", if (onBoat) "Your Boat" else if (onCloud) "Cloud" else machine ?: "None connected", enabled = task.bot == null,
                note = (if (onBoat) boat?.line else row?.line)?.takeIf { onCloud && large }) { machines = true }
            DropdownMenu(machines, { machines = false }, containerColor = Wain.raised) {
                // Cloud first, with its org and balance or why it can't be picked.
                if (row != null) {
                    DropdownMenuItem(
                        {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                                Column(Modifier.padding(vertical = 8.dp)) {
                                    Text("Cloud", style = Wain.Font.body.copy(color = if (row.greyed) Wain.tertiary else Wain.text))
                                    Text(row.line, style = Wain.Font.footnote.copy(color = if (row.greyed) Wain.tertiary else Wain.secondary))
                                    // At the largest font "80% used" drops under the org, or the row runs off the menu.
                                    if (row.low && large) Box(Modifier.padding(top = 4.dp)) { CloudLowMark() }
                                    if (row.connect) Text("Connect GitHub",
                                        Modifier.padding(top = 8.dp).clip(CircleShape).background(Wain.card).clickable {
                                            machines = false
                                            val orgs = store.cloud.state?.orgs.orEmpty()
                                            if (orgs.size == 1) connect(orgs[0]) else if (orgs.isNotEmpty()) connecting = orgs
                                        }.padding(horizontal = 14.dp, vertical = 8.dp),
                                        style = Wain.Font.footnoteStrong.copy(color = Wain.text))
                                }
                                if (row.low && !large) CloudLowMark()
                            }
                        },
                        { pickCloud(); machines = false },
                        enabled = !row.greyed,
                        leadingIcon = { Icon(Icons.Outlined.Cloud, null, Modifier.size(20.dp), tint = if (row.greyed) Wain.tertiary else Wain.secondary) },
                        trailingIcon = { if (onCloud && !onBoat) Icon(Icons.Filled.Check, null, Modifier.size(18.dp), tint = Wain.text) },
                    )
                }
                // The reader's own Boat beside Cloud, billed by Boat, or why it can't be picked.
                if (row != null && boat != null) DropdownMenuItem(
                    {
                        Column(Modifier.padding(vertical = 8.dp)) {
                            Text("Your Boat", style = Wain.Font.body.copy(color = if (boat.greyed) Wain.tertiary else Wain.text))
                            Text(boat.line, style = Wain.Font.footnote.copy(color = if (boat.greyed) Wain.tertiary else Wain.secondary))
                            if (boat.fix) Text("Fix",
                                Modifier.padding(top = 8.dp).clip(CircleShape).background(Wain.card).clickable {
                                    machines = false
                                    fixBoat()
                                }.padding(horizontal = 14.dp, vertical = 8.dp),
                                style = Wain.Font.footnoteStrong.copy(color = Wain.text))
                        }
                    },
                    { task.pickBoat(); machines = false },
                    enabled = !boat.greyed,
                    leadingIcon = { Glyph24(20.dp) { boatGlyph(if (boat.greyed) Wain.tertiary else Wain.secondary) } },
                    trailingIcon = { if (onBoat) Icon(Icons.Filled.Check, null, Modifier.size(18.dp), tint = Wain.text) },
                )
                if (row != null) HorizontalDivider(color = Wain.hairline)
                for (s in task.connected) DropdownMenuItem(
                    { Text(s.name, style = Wain.Font.body) }, { task.pickServer(s.id); machines = false },
                    leadingIcon = { Icon(Icons.Outlined.Dns, null, Modifier.size(20.dp), tint = Wain.secondary) },
                    trailingIcon = { if (!onCloud && s.id == server) Icon(Icons.Filled.Check, null, Modifier.size(18.dp), tint = Wain.text) },
                )
                // Down machines keep their place, greyed like Cloud's row, in the Servers list's words (#340).
                for (s in task.offline) DropdownMenuItem(
                    {
                        Column(Modifier.padding(vertical = 8.dp)) {
                            Text(s.name, style = Wain.Font.body.copy(color = Wain.tertiary))
                            Text(store.stateLabel(s.id), style = Wain.Font.footnote.copy(color = Wain.tertiary))
                        }
                    },
                    {}, enabled = false,
                    leadingIcon = { Icon(Icons.Outlined.Dns, null, Modifier.size(20.dp), tint = Wain.tertiary) },
                )
            }
        }
        if (onCloud) Box {
            // The sizes, the default marked and those past the payer's plan greyed with the plan they need.
            // On a Boat, the ones Boat offers, none blocked: Boat bills them.
            val state = store.cloud.state
            val blocked = if (onBoat) emptyMap() else task.payer?.blocked.orEmpty()
            val offered = if (onBoat) boat?.sizes.orEmpty().map { CloudSize(it, CloudText.sizeName(it, state?.sizes.orEmpty()) ?: it) }
                else state?.sizes.orEmpty()
            PickLine({ VectorIcon(Icons.Outlined.Memory) }, "Size", CloudText.sizeName(task.size, state?.sizes.orEmpty()).orEmpty()) { sizes = true }
            DropdownMenu(sizes, { sizes = false }, containerColor = Wain.raised) {
                for (sz in offered) DropdownMenuItem(
                    {
                        Column(Modifier.padding(vertical = 6.dp)) {
                            Text(sz.name, style = Wain.Font.body)
                            val line = blocked[sz.id] ?: "Default".takeIf { sz.id == state?.defaultSize && !onBoat }
                            line?.let { Text(it, style = Wain.Font.footnote.copy(color = Wain.secondary)) }
                        }
                    },
                    { task.cloudSize = sz.id; sizes = false },
                    enabled = sz.id !in blocked,
                    trailingIcon = { if (sz.id == task.size) Icon(Icons.Filled.Check, null, Modifier.size(18.dp), tint = Wain.text) },
                )
            }
        }
        if (onCloud) {
            val repo = task.cloudRepo
            PickLine({ VectorIcon(Icons.Outlined.Folder) }, "Project",
                repo?.let { if (large) it else it.substringAfterLast('/') } ?: "Pick one") { open(TaskPage.CloudProject) }
        } else if (task.bot == null) {
            val clone = task.clone
            PickLine({ VectorIcon(Icons.Outlined.Folder) }, "Project",
                clone?.let { "${it.name} · clones onto ${machine ?: "this machine"} first" } ?: task.project ?: "Pick one",
                enabled = server != null) { open(TaskPage.Project) }
            Row(Modifier.fillMaxWidth().height(56.dp).clickable { task.pickWorktree(!task.worktree) }.padding(horizontal = 24.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) { VectorIcon(Icons.Outlined.AccountTree) }
                Text("Worktree", Modifier.weight(1f), style = Wain.Font.body.copy(lineHeight = 24.sp))
                PickSwitch(task.worktree) { task.pickWorktree(it) }
            }
            if (clone == null && branches != null) BranchLine(task, branches, setBranches, setError) { open(TaskPage.Base) }
            branchError?.let { Text(sentence(it), Modifier.padding(start = 64.dp, end = 24.dp, bottom = 8.dp), style = Wain.Font.footnote.copy(color = Wain.destructive)) }
        }
        PickLine({ AgentMark(task.harness, 20.dp, Wain.secondary) }, "Agent",
            listOfNotNull(task.model?.label ?: task.modelId.ifEmpty { Picks.agentLabels[task.harness] ?: task.harness }, task.effort?.let { Picks.effortLabels[it] ?: it })
                .joinToString(" · ")) { open(TaskPage.Agent) }
        val noticeRepo = task.cloudRepo
        if ((denied || notice != null) && noticeRepo != null) Box(Modifier.padding(start = 16.dp, end = 16.dp, top = 16.dp)) {
            BaseNoticeCard(noticeRepo, denied, !task.sending && !checkingAccess, setUp, skip) { open(TaskPage.CloudProject) }
        }

        task.failure?.let {
            Text(it,
                Modifier.padding(horizontal = 24.dp, vertical = 8.dp), style = Wain.Font.footnote.copy(color = Wain.destructive))
        }
        if (!denied) Row(Modifier.fillMaxWidth().padding(start = 24.dp, end = 16.dp, top = 24.dp), verticalAlignment = Alignment.CenterVertically) {
            Spacer(Modifier.weight(1f))
            // A draft names a folder the machine holds, which a project still to clone is not.
            if (task.hasText && task.clone == null && !onCloud) Text("Save draft", Modifier.clip(CircleShape).clickable(enabled = !task.sending) {
                scope.launch { if (task.saveDraft()) dismiss() }
            }.padding(horizontal = 16.dp, vertical = 12.dp), style = Wain.Font.footnote.copy(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium))
            // Faded through its colours rather than `alpha`, whose layer dropped the fill here beside Save draft.
            val dim = if (task.ready && !checkingAccess) 1f else 0.4f
            Row(
                Modifier.heightIn(min = 48.dp).widthIn(max = 288.dp).clip(CircleShape).background(Wain.primary.copy(alpha = dim))
                    .clickable(enabled = task.ready && !checkingAccess, role = Role.Button, onClick = start).padding(horizontal = 24.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                val ink = Wain.Font.footnote.copy(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium, color = Wain.onPrimary.copy(alpha = dim))
                if (task.sending) {
                    CircularProgressIndicator(Modifier.size(16.dp), color = Wain.onPrimary, strokeWidth = 2.dp)
                    // `clone_progress` while the clone runs: git's own lines, which say how far it is.
                    task.cloneLine?.takeIf { task.clone != null }?.let { Text(it, style = ink, maxLines = 1, overflow = TextOverflow.Ellipsis) }
                } else Text(when {
                    task.clone != null && !onCloud -> "Clone and start"
                    notice != null -> "Start without a base"
                    else -> "Start task"
                }, style = ink)
            }
        }
    }
    connecting?.let { orgs ->
        AlertDialog(
            onDismissRequest = { connecting = null },
            containerColor = Wain.card,
            title = { Text("Connect GitHub to which organization?", style = Wain.Font.headline) },
            text = {
                Column {
                    for (org in orgs) Text(org.name, Modifier.fillMaxWidth().clickable { connecting = null; connect(org) }.padding(vertical = 12.dp),
                        style = Wain.Font.body)
                }
            },
            confirmButton = { TextButton({ connecting = null }) { Text("Cancel", color = Wain.text) } },
        )
    }
}

/**
 * Under Worktree: "Start from" when it is on and the repo offers a base, "Branch" when it is off.
 * A clean checkout switches branch at once; uncommitted files ask Bring or Stash, as the desktop does.
 */
@Composable
private fun BranchLine(task: NewTask, branches: BranchList, set: (BranchList) -> Unit, setError: (String?) -> Unit, pickBase: () -> Unit) {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    var menu by remember { mutableStateOf(false) }
    var switching by remember { mutableStateOf<String?>(null) }
    val server = task.server ?: return
    val cwd = task.cwd ?: return

    fun checkout(branch: String, stash: Boolean) {
        scope.launch {
            setError(null)
            runCatching { decodeOrNull<BranchList>(store.call(server, "checkout_branch", jsonOf("cwd" to cwd, "branch" to branch, "stash" to stash))) }
                .onSuccess { it?.let(set) }
                // Git refusing names the files in the way, which is the part to act on.
                .onFailure { setError(it.message) }
        }
    }

    if (task.worktree) {
        if (branches.offersWorktreeBase) PickLine({}, "Start from", task.base ?: branches.defaultBranch ?: branches.current.orEmpty(), onClick = pickBase)
        return
    }
    val current = branches.current ?: return
    Box {
        PickLine({}, "Branch", current) { menu = true }
        DropdownMenu(menu, { menu = false }, containerColor = Wain.raised) {
            for (b in branches.branches) DropdownMenuItem(
                { Text(b, style = Wain.Font.body, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                {
                    menu = false
                    if (b != current) scope.launch {
                        // Counted afresh: the agent or an editor may have written since the sheet opened.
                        val fresh = runCatching { decodeOrNull<BranchList>(store.call(server, "list_branches", jsonOf("cwd" to cwd))) }.getOrNull() ?: branches
                        set(fresh)
                        if (fresh.dirty > 0) switching = b else checkout(b, false)
                    }
                },
                trailingIcon = { if (b == current) Icon(Icons.Filled.Check, null, Modifier.size(18.dp), tint = Wain.text) },
            )
        }
    }
    switching?.let { b ->
        val n = branches.dirty
        val label = Wain.Font.subhead.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium)
        AlertDialog(
            onDismissRequest = { switching = null },
            containerColor = Wain.raised,
            title = { Text(if (n == 1) "1 uncommitted file" else "$n uncommitted files", style = Wain.Font.body.copy(fontSize = 24.sp, lineHeight = 32.sp)) },
            text = { Text("Switching to $b. Bring moves them with you; Stash keeps them here, saved for later.", style = Wain.Font.subhead.copy(color = Wain.secondary, fontSize = 14.sp)) },
            // Stacked, as the board draws them: side by side, two long labels and Cancel crowd the row.
            confirmButton = {
                Column(horizontalAlignment = Alignment.End) {
                    for ((text, stash) in listOf("Bring changes" to false, "Stash changes" to true, "Cancel" to null)) {
                        TextButton({ switching = null; stash?.let { checkout(b, it) } }, Modifier.heightIn(min = 48.dp)) { Text(text, style = label) }
                    }
                }
            },
        )
    }
}

/** A page's head: the back arrow and its title. */
@Composable
private fun PageHead(title: String, back: () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(start = 8.dp, end = 24.dp, top = 4.dp, bottom = 12.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        IconButton(back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back", tint = Wain.text) }
        Text(title, style = TitleStyle())
    }
}

@Composable
private fun PageColumn(content: @Composable ColumnScope.() -> Unit) =
    Column(Modifier.fillMaxWidth().imePadding().navigationBarsPadding().verticalScroll(rememberScrollState()).padding(bottom = 24.dp), content = content)

@Composable
private fun Heading(text: String) = Text(text, Modifier.padding(horizontal = 24.dp, vertical = 8.dp),
    style = Wain.Font.footnote.copy(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium, color = Wain.secondary))

/** One radio row: the pick marked, its title and an optional line under it. */
@Composable
private fun RadioLine(picked: Boolean, title: String, detail: String? = null, pick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).selectable(picked, role = Role.RadioButton, onClick = pick).padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        RadioButton(picked, null, Modifier.size(40.dp), colors = RadioButtonDefaults.colors(selectedColor = Wain.link, unselectedColor = Wain.secondary))
        Column {
            Text(title, style = Wain.Font.body.copy(lineHeight = 24.sp), maxLines = 1, overflow = TextOverflow.Ellipsis)
            detail?.let { Text(it, style = Wain.Font.footnote.copy(fontSize = 14.sp, lineHeight = 20.sp, color = Wain.secondary), maxLines = 1) }
        }
    }
}

/**
 * Project: the picked machine's projects; the other connected machines' that it lacks, by
 * GitHub repo, each picked to clone; then Clone from GitHub and Attach a folder.
 */
@Composable
private fun ProjectPage(task: NewTask, back: () -> Unit, open: (TaskPage) -> Unit) {
    val store = LocalStore.current
    val server = task.server
    val machine = server?.let { store.name(it) } ?: "this machine"
    PageColumn {
        PageHead("Project", back)
        Heading("On $machine")
        val choices = task.projectChoices
        if (choices.isEmpty()) Text("No projects on $machine yet.", Modifier.padding(horizontal = 24.dp, vertical = 8.dp), style = Wain.Font.body.copy(color = Wain.tertiary))
        for (c in choices) RadioLine(task.clone == null && c == task.projectChoice, c.label) { task.pick(c); back() }
        val offers = cloneOffers(
            server?.let { store.projects[it] }.orEmpty(),
            task.connected.filter { it.id != server }.map { s -> s.name to store.projects[s.id].orEmpty() },
        )
        if (offers.isNotEmpty()) {
            HorizontalDivider(Modifier.padding(vertical = 8.dp), color = Wain.hairline)
            Heading("On your other machines")
            for (o in offers) Row(
                Modifier.fillMaxWidth().height(64.dp).clickable { task.pickClone(o); back() }.padding(start = 24.dp, end = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                VectorIcon(Icons.Outlined.Folder)
                Column(Modifier.weight(1f)) {
                    Text(o.name, style = Wain.Font.body.copy(lineHeight = 24.sp), maxLines = 1)
                    Text("${o.slug} · on ${o.machine}", style = Wain.Font.footnote.copy(fontSize = 14.sp, lineHeight = 20.sp, color = Wain.secondary),
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                if (task.clone == o) Icon(Icons.Filled.Check, "Picked", Modifier.padding(horizontal = 12.dp).size(20.dp), tint = Wain.link)
                else Text("Clone", Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                    style = Wain.Font.footnote.copy(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium, color = Wain.link))
            }
            Text("Not on $machine yet. Picking one clones it into ~/wain before the task starts.",
                Modifier.padding(horizontal = 24.dp, vertical = 8.dp), style = Wain.Font.footnote.copy(fontSize = 12.sp, lineHeight = 16.sp, color = Wain.tertiary))
        }
        HorizontalDivider(Modifier.padding(vertical = 8.dp), color = Wain.hairline)
        ActionLine(Icons.Outlined.Download, "Clone from GitHub", server != null) { open(TaskPage.Clone) }
        ActionLine(Icons.Outlined.CreateNewFolder, "Attach a folder on $machine", server != null) { open(TaskPage.Attach) }
    }
}

@Composable
private fun ActionLine(icon: ImageVector, label: String, enabled: Boolean, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().height(56.dp).alpha(if (enabled) 1f else 0.4f).clickable(enabled = enabled, onClick = onClick).padding(horizontal = 24.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Icon(icon, null, Modifier.size(22.dp), tint = Wain.text)
        Text(label, style = Wain.Font.body.copy(lineHeight = 24.sp))
    }
}

/** Agent: the machine's agents, the model, then effort, fast mode and permissions where they apply. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AgentPage(task: NewTask, back: () -> Unit, more: () -> Unit) {
    val store = LocalStore.current
    val machine = if (task.onBoat) "Your Boat" else if (task.onCloud) "Cloud" else task.server?.let { store.name(it) } ?: "this machine"
    val model = task.model
    PageColumn {
        PageHead("Agent", back)
        val agents = task.available.filter { it.available }
        if (agents.isNotEmpty()) {
            Heading("Agents on $machine")
            FlowRow(Modifier.padding(horizontal = 24.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                for (a in agents) FilterPill(a.label, a.harness == task.harness) { task.pickHarness(a.harness) }
            }
            Spacer(Modifier.height(8.dp))
        }
        Heading("Model")
        FlowRow(Modifier.padding(horizontal = 24.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            for ((id, label) in shortlisted(task.list, task.harness, task.modelId)) FilterPill(label, id == task.modelId) { task.pickModel(id) }
            if (task.list.isNotEmpty()) FilterPill("More models", false, onClick = more)
        }
        HorizontalDivider(Modifier.padding(top = 16.dp, bottom = 8.dp), color = Wain.hairline)
        if (model != null && model.efforts.isNotEmpty()) {
            MenuLine("Effort", task.effort?.let { Picks.effortLabels[it] ?: it }.orEmpty(), model.efforts.map { it to (Picks.effortLabels[it] ?: it) },
                task.effort, task::pickEffort)
        }
        if (Picks.offersFast(task.harness, model)) Row(Modifier.fillMaxWidth().height(56.dp).clickable { task.pickFast(!task.fast) }.padding(horizontal = 24.dp),
            verticalAlignment = Alignment.CenterVertically) {
            Text("Fast mode", Modifier.weight(1f), style = Wain.Font.body.copy(lineHeight = 24.sp))
            PickSwitch(task.fast) { task.pickFast(it) }
        }
        if (task.harness == "codex") {
            LaunchedEffect(task.server, task.cwd) { task.checkCodexPermissions() }
            Heading("Permissions")
            Column(Modifier.padding(horizontal = 24.dp)) {
                CodexPermissionRows(task.selectedStance, task.codexOptions, task::pickStance)
            }
        } else if (Picks.offersStances(task.harness)) {
            MenuLine("Permissions", Picks.stanceLabel(task.selectedStance), Picks.stances.filter { Picks.honours(task.harness, it.first) },
                Picks.stanceFor(task.harness, task.stance), task::pickStance)
        }
    }
}

/** A row whose value comes from a menu: its title over the value, and the menu's mark. */
@Composable
private fun <T> MenuLine(title: String, value: String, choices: List<Pair<T, String>>, selected: T?, pick: (T) -> Unit) {
    var open by remember { mutableStateOf(false) }
    Box {
        Row(Modifier.fillMaxWidth().height(64.dp).clickable { open = true }.padding(horizontal = 24.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(title, style = Wain.Font.body.copy(lineHeight = 22.sp))
                Text(value, style = Wain.Font.footnote.copy(fontSize = 14.sp, lineHeight = 18.sp, color = Wain.secondary), maxLines = 1)
            }
            Icon(Icons.Filled.ExpandMore, null, Modifier.size(22.dp), tint = Wain.secondary)
        }
        Box(Modifier.align(Alignment.BottomEnd).padding(end = 24.dp)) {
            DropdownMenu(open, { open = false }, containerColor = Wain.raised) {
                for ((v, label) in choices) DropdownMenuItem(
                    { Text(label, style = Wain.Font.body) }, { open = false; pick(v) },
                    trailingIcon = { if (v == selected) Icon(Icons.Filled.Check, null, Modifier.size(18.dp), tint = Wain.text) },
                )
            }
        }
    }
}

/** Start from: the default branch, fetched fresh, then local and remote-only branches, narrowed by a filter. */
@Composable
private fun BasePage(task: NewTask, branches: BranchList, back: () -> Unit) {
    var query by remember { mutableStateOf("") }
    val (default, local, remote) = branches.worktreeOptions(query)
    PageColumn {
        PageHead("Start from", back)
        Box(Modifier.padding(horizontal = 16.dp, vertical = 4.dp)) { SearchField(query, "Filter branches") { query = it } }
        default?.let { RadioLine(task.worktreeBase == null, it, "Default branch, fetched fresh") { task.worktreeBase = null; back() } }
        for (b in local) RadioLine(task.worktreeBase == b, b) { task.worktreeBase = b; back() }
        if (remote.isNotEmpty()) {
            Heading("On the remote")
            for (b in remote) RadioLine(task.worktreeBase == b, b) { task.worktreeBase = b; back() }
        }
        if (default == null && local.isEmpty() && remote.isEmpty()) Text("No branch matches.", Modifier.padding(24.dp), style = Wain.Font.body.copy(color = Wain.tertiary))
    }
}

@Composable
private fun VectorIcon(icon: ImageVector) = Icon(icon, null, Modifier.size(22.dp), tint = Wain.secondary)

@Composable
private fun PickLine(icon: @Composable () -> Unit, title: String, value: String, enabled: Boolean = true, note: String? = null, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(enabled = enabled, onClick = onClick).padding(horizontal = 24.dp, vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) { icon() }
        Column {
            val line = Wain.Font.footnote.copy(fontSize = 14.sp, lineHeight = 18.sp, color = Wain.secondary)
            Text(title, style = Wain.Font.body.copy(lineHeight = 22.sp))
            Text(value, style = line, maxLines = 1, overflow = TextOverflow.Ellipsis)
            note?.let { Text(it, style = line) }
        }
    }
}

/**
 * A Cloud task's repo: every repo the reader's orgs connected on GitHub, by org. None has to be
 * on any of the reader's machines; the Cloud machine clones it.
 */
@Composable
private fun CloudProjectPage(task: NewTask, back: () -> Unit) {
    val store = LocalStore.current
    LaunchedEffect(Unit) { store.loadCloudRepos() }
    val groups = store.cloud.repos
    PageColumn {
        PageHead("Project", back)
        if (groups.isEmpty()) Text(if (store.cloud.reposLoading) "Reading repositories…" else "None of your organizations has connected GitHub yet.",
            Modifier.padding(horizontal = 24.dp, vertical = 8.dp), style = Wain.Font.body.copy(color = Wain.tertiary))
        groups.forEachIndexed { i, g ->
            if (i > 0) HorizontalDivider(Modifier.padding(vertical = 8.dp), color = Wain.hairline)
            Heading(g.org.name)
            for (slug in g.repos) RadioLine(task.cloudRepo.equals(slug, ignoreCase = true), slug.substringAfterLast('/'), slug) {
                task.pickCloudRepo(slug)
                back()
            }
        }
        if (groups.isNotEmpty()) Text("Repos each organization connected on GitHub. The Cloud machine clones the one you pick.",
            Modifier.padding(horizontal = 24.dp, vertical = 8.dp), style = Wain.Font.footnote.copy(fontSize = 12.sp, lineHeight = 16.sp, color = Wain.tertiary))
    }
}

/** "Which organization pays?": asked once where two of the reader's orgs hold the repo. The server remembers the pick. */
@Composable
private fun PayerPage(task: NewTask, back: () -> Unit, picked: () -> Unit) {
    val state = task.cloudStateForRepo
    val held = state?.repo?.orgIds.orEmpty()
    val orgs = state?.orgs.orEmpty().filter { it.id in held }
    PageColumn {
        PageHead("Which organization pays?", back)
        if (state == null) {
            CircularProgressIndicator(Modifier.align(Alignment.CenterHorizontally).size(24.dp), color = Wain.secondary)
            return@PageColumn
        }
        for (org in orgs) {
            val on = task.payer?.id == org.id
            Row(
                Modifier.fillMaxWidth().heightIn(min = 72.dp)
                    .selectable(on, role = Role.RadioButton) {
                        if (org.id in task.cloudStateForRepo?.repo?.orgIds.orEmpty()) {
                            task.cloudOrg = org.id
                            picked()
                        }
                    }
                    .padding(start = 24.dp, end = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                OrgBadge(org.id, org.name, 40.dp)
                Column(Modifier.weight(1f)) {
                    Text(org.name, style = Wain.Font.body.copy(lineHeight = 24.sp))
                    Text(CloudText.badge(org), style = Wain.Font.footnote.copy(fontSize = 14.sp, lineHeight = 20.sp, color = Wain.secondary))
                }
                RadioButton(on, null, Modifier.size(40.dp), colors = RadioButtonDefaults.colors(selectedColor = Wain.link, unselectedColor = Wain.secondary))
            }
        }
        Text("You're in ${CloudText.count(orgs.size)} organizations with Cloud. The task's time comes out of the one you pick.",
            Modifier.padding(horizontal = 24.dp, vertical = 8.dp), style = Wain.Font.footnote.copy(fontSize = 12.sp, lineHeight = 16.sp, color = Wain.tertiary))
    }
}
