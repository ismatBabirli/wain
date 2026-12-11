package com.wainhq.wain.ui

import androidx.compose.material.icons.outlined.Cloud
import androidx.compose.material.icons.outlined.DarkMode
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.foundation.gestures.detectDragGesturesAfterLongPress
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.boundsInRoot
import androidx.compose.ui.unit.IntOffset
import androidx.compose.foundation.layout.offset
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import com.wainhq.wain.model.ProjectRun
import kotlin.math.roundToInt
import com.wainhq.wain.store.offline
import com.wainhq.wain.store.cloudMachine
import com.wainhq.wain.store.chatSetting
import com.wainhq.wain.store.sleep
import androidx.compose.material.icons.outlined.Circle
import com.wainhq.wain.wire.decodeList
import com.wainhq.wain.store.DraftItem
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Add
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.DoneAll
import androidx.compose.material.icons.outlined.QrCodeScanner
import androidx.compose.material.icons.outlined.RadioButtonChecked
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.outlined.WifiOff
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.runtime.mutableFloatStateOf
import com.wainhq.wain.model.ListRow
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.model.Stage
import com.wainhq.wain.model.runsOn
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.wire.parseDate
import com.wainhq.wain.wire.shortAge
import com.wainhq.wain.store.allBots
import com.wainhq.wain.store.botChat
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.Calendar

private const val PAGE = 40

/**
 * The Tasks tab: every shown machine's tasks, the desktop sidebar's runs, bots left to their own
 * tab. Its title is the menu for Live, Drafts and Settled; projects are filter chips.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ListScreen(list: LazyListState, nav: TabNav, sheets: TabSheets, machineButton: Boolean) {
    val openSession = nav.openSession
    val openSettings = nav.openSettings
    val addServer = nav.addServer
    val store = LocalStore.current
    // What a sleep stopped (#396), said once where the reader slept it.
    store.sleepNote?.let { note ->
        AlertDialog(
            onDismissRequest = { store.sleepNote = null },
            containerColor = Wain.card,
            title = { Text("Session asleep", style = Wain.Font.headline) },
            text = { Text(note, style = Wain.Font.subhead.copy(color = Wain.secondary)) },
            confirmButton = { TextButton({ store.sleepNote = null }) { Text("OK", color = Wain.secondary) } },
        )
    }
    // What sleep would stop, asked before anything is interrupted (#396).
    store.sleepAsk?.let { (askKey, ask) ->
        val (blocked, token) = ask
        AlertDialog(
            onDismissRequest = { store.sleepAsk = null },
            containerColor = Wain.card,
            title = { Text("Sleep this session?", style = Wain.Font.headline) },
            text = { Text(blocked.joinToString("\n"), style = Wain.Font.subhead.copy(color = Wain.secondary)) },
            confirmButton = {
                TextButton({
                    store.sleepAsk = null
                    store.scope.launch { store.sleep(askKey, confirmedToken = token) }
                }) { Text("Sleep anyway", color = Wain.destructive) }
            },
            dismissButton = { TextButton({ store.sleepAsk = null }) { Text("Keep awake", color = Wain.secondary) } },
        )
    }
    val scope = rememberCoroutineScope()
    var settled by rememberSaveable { mutableStateOf(false) }
    var drafts by rememberSaveable { mutableStateOf(false) }
    val task = LocalNewTask.current
    var project by rememberSaveable { mutableStateOf<String?>(null) }
    var refreshing by remember { mutableStateOf(false) }
    var shown by remember(settled, project) { mutableIntStateOf(PAGE) }
    var menu by remember { mutableStateOf(false) }

    val names = store.shown.flatMap { store.projects[it.id].orEmpty() }.map { it.name }.distinct().sorted()
    // A picked project that leaves the list is ignored rather than showing nothing.
    val filter = project?.takeIf { it in names }
    val runs = if (drafts) emptyList() else store.runs(filter, settled)
    val connected = store.shown.count { store.serverState[it.id] == ConnState.Connected }

    // The row whose Delete is waiting on its confirm.
    var deleting by remember { mutableStateOf<ListRow?>(null) }
    // Project-group headers (#453): their measured middles judge a drag, and
    // the group being renamed meanwhile.
    var renaming by remember { mutableStateOf<ProjectRun?>(null) }
    var renameText by remember { mutableStateOf("") }
    var headerMids by remember { mutableStateOf(mapOf<String, Float>()) }
    var dragKey by remember { mutableStateOf<String?>(null) }
    var dragDy by remember { mutableFloatStateOf(0f) }
    var dragTarget by remember { mutableStateOf<String?>(null) }
    var dragAfter by remember { mutableStateOf(false) }
    // Read whatever the view, and again as servers come up: an empty live list counts what was settled today.
    LaunchedEffect(settled, connected) { if (connected > 0) store.loadSettled() }
    // Every connected server's drafts, newest first. A server whose read fails keeps what it last said,
    // so a dropped reply never reads as no drafts.
    var draftRows by remember { mutableStateOf(listOf<Pair<String, DraftItem>>()) }
    var draftsError by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(drafts, connected, store.draftsRevision) {
        var all = listOf<Pair<String, DraftItem>>()
        var failed: String? = null
        for (s in store.shown.filter { store.serverState[it.id] == ConnState.Connected }) {
            val read = runCatching { decodeList<DraftItem>(store.call(s.id, "list_drafts")) }
            read.exceptionOrNull()?.let { failed = it.message ?: "The server didn't answer." }
            all = all + (read.getOrNull()?.map { s.id to it } ?: draftRows.filter { it.first == s.id })
        }
        draftRows = all.sortedByDescending { it.second.created.orEmpty() }
        draftsError = failed
    }

    Column(Modifier.fillMaxSize()) {
        val title = when { drafts -> "Drafts"; settled -> "Settled"; else -> "Tasks" }
        TabBar(title, sheets, machineButton, menu = {
            Box {
                Row(Modifier.clip(RoundedCornerShape(Wain.Radius.md)).clickable { menu = true }.padding(end = 4.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(title, style = TitleStyle())
                    Glyph24(20.dp) { drawPath(androidx.compose.ui.graphics.vector.PathParser().parsePathString("M7 10l5 5 5-5z").toPath(), Wain.secondary) }
                }
                DropdownMenu(menu, { menu = false }, containerColor = Wain.raised) {
                    for ((label, d, st) in listOf(Triple("Live", false, false), Triple("Drafts", true, false), Triple("Settled", false, true))) {
                        DropdownMenuItem(
                            { Text(label, style = Wain.Font.body) },
                            { drafts = d; settled = st; menu = false },
                            trailingIcon = { if (drafts == d && settled == st) Glyph24(18.dp) { checkGlyph(Wain.text, 2.2f) } },
                        )
                    }
                }
            }
        }) {
            // The desktop's two pages. Reachable with every server down: each draws its last read.
            if (store.live.isNotEmpty()) {
                BarAction("Pull requests", nav.openPulls) { prGlyph(Wain.text) }
                BarAction("Issues", nav.openIssues) { issuesGlyph(Wain.text) }
            }
        }

        Box(Modifier.weight(1f)) {
        PullToRefreshBox(
            isRefreshing = refreshing,
            onRefresh = {
                refreshing = true
                scope.launch {
                    store.refresh()
                    if (settled) store.loadSettled()
                    store.draftsRevision++
                    refreshing = false
                }
            },
            modifier = Modifier.fillMaxSize(),
        ) {
            val rows = runs.filter { filter != null || !it.collapsed }.flatMap { it.rows }
            val visibleKeys = runs.filter { it.attached }.map { it.key }.distinct()
            val empty = !settled && !drafts && runs.isEmpty()
            LazyColumn(Modifier.fillMaxSize(), state = list, contentPadding = PaddingValues(top = 4.dp, bottom = 96.dp)) {
                for (s in store.shown) {
                    val h = store.health(s.id) ?: continue
                    if (store.serverState[s.id] != ConnState.Connected && !h.needsYou) continue
                    item("health-${s.id}") {
                        Box(Modifier.padding(start = 16.dp, end = 16.dp, bottom = 14.dp)) {
                            HealthBanner(h, retry = { store.retry(s.id) }, fix = { openSettings(s.id) })
                        }
                    }
                }
                if (names.size > 1 && (filter != null || rows.isNotEmpty() || drafts)) {
                    item("projects") { ProjectStrip(names, filter) { project = it } }
                }
                if (drafts) {
                    val shownDrafts = draftRows.filter { filter == null || it.second.project == filter }
                    draftsError?.let { err ->
                        item("drafts-error") {
                            Row(Modifier.padding(horizontal = 20.dp).height(44.dp), verticalAlignment = Alignment.CenterVertically) {
                                Text("Couldn't load drafts. ${sentence(err)}", Modifier.weight(1f), style = Wain.Font.subhead.copy(color = Wain.secondary), maxLines = 2)
                                Text("Retry", Modifier.clickable { store.draftsRevision++ }.padding(8.dp), style = Wain.Font.pill)
                            }
                        }
                    }
                    if (shownDrafts.isEmpty() && draftsError == null) item("no-drafts") {
                        Text("No drafts.", Modifier.padding(start = 20.dp).height(44.dp), style = Wain.Font.subhead.copy(color = Wain.tertiary))
                    }
                    shownDrafts.forEach { (server, d) ->
                        item("draft-$server-${d.id}") {
                            // A draft opens in the new-task sheet, on its own picks, ready to start or edit.
                            DraftRow(d) { task.open(d, server); sheets.newTask() }
                        }
                    }
                }
                if (settled && runs.isEmpty()) {
                    item("none") {
                        val err = store.settledError
                        if (err == null) {
                            Text("Nothing settled.", Modifier.padding(start = 20.dp).height(44.dp), style = Wain.Font.subhead.copy(color = Wain.tertiary))
                        } else Row(Modifier.padding(horizontal = 20.dp).height(44.dp), verticalAlignment = Alignment.CenterVertically) {
                            Text("Couldn't load settled tasks. ${sentence(err)}", Modifier.weight(1f), style = Wain.Font.subhead.copy(color = Wain.secondary), maxLines = 2)
                            Text("Retry", Modifier.clickable { scope.launch { store.loadSettled() } }.padding(8.dp), style = Wain.Font.pill)
                        }
                    }
                }
                var left = shown
                runs.forEachIndexed { r, run ->
                    val folded = run.collapsed && filter == null
                    // A collapsed header draws even past the page: it spends no
                    // rows, and skipping it would strand it unexpandable (#453 review).
                    if (left <= 0 && !folded) return@forEachIndexed
                    if (r > 0) item("gap-$r") { Spacer(Modifier.height(16.dp)) }
                    val waiting = run.rows.count { store.isAsking(it.key) }
                    val unread = run.rows.count { it.item.status == "completed" }
                    if (dragTarget == run.key && dragKey != null && !dragAfter) item("insert-before-${run.key}") {
                        Box(Modifier.padding(horizontal = 14.dp, vertical = 2.dp).height(2.dp).background(Wain.accent))
                    }
                    if (run.key == "pinned") item("pinned") {
                        Text("Pinned", Modifier.padding(start = 22.dp, bottom = 4.dp), style = Wain.Font.footnote.copy(color = Wain.secondary))
                    } else item("head-${run.key}") {
                        ProjectHeader(run, folded, waiting, unread = unread,
                            dragging = dragKey == run.key, dragDy = dragDy,
                            onToggle = { scope.launch { store.setProjectCollapsed(run.key, !run.collapsed) } },
                            onRename = { renameText = run.label; renaming = run },
                            onFrame = { headerMids = headerMids + (run.key to it) },
                            onDragChanged = { total ->
                                dragKey = run.key; dragDy = total
                                val mine = headerMids[run.key]
                                if (mine != null) {
                                    val mid = mine + total
                                    val others = headerMids.filterKeys { it != run.key && it in visibleKeys }.entries.sortedBy { it.value }
                                    val past = others.takeWhile { mid > it.value }
                                    if (others.isNotEmpty() && past.size >= others.size) {
                                        dragTarget = others.last().key; dragAfter = true
                                    } else if (others.isNotEmpty()) {
                                        dragTarget = others[past.size].key; dragAfter = false
                                    }
                                }
                            },
                            onDragEnd = {
                                val k = dragKey; val t = dragTarget; val a = dragAfter
                                dragKey = null; dragDy = 0f; dragTarget = null
                                if (k != null && t != null && t != k) scope.launch { store.moveProjectGroup(k, t, a) }
                            },
                            onDragCancel = { dragKey = null; dragDy = 0f; dragTarget = null },
                            onMoveStep = { delta ->
                                val at = visibleKeys.indexOf(run.key)
                                val target = visibleKeys.getOrNull(at + delta)
                                if (at >= 0 && target != null) scope.launch { store.moveProjectGroup(run.key, target, delta > 0) }
                            },
                            canUp = visibleKeys.indexOf(run.key) > 0,
                            canDown = visibleKeys.indexOf(run.key).let { at -> at >= 0 && at < visibleKeys.size - 1 })
                    }
                    if (dragTarget == run.key && dragKey != null && dragAfter) item("insert-after-${run.key}") {
                        Box(Modifier.padding(horizontal = 14.dp, vertical = 2.dp).height(2.dp).background(Wain.accent))
                    }
                    if (!folded) {
                    // A nest is never cut: the page runs on past rows hanging under one already shown.
                    var cut = run.rows.size
                    if (run.rows.size > left) {
                        cut = left
                        while (cut < run.rows.size && run.rows[cut].depth > 0) cut++
                    }
                    left -= cut
                    val rowsHere = run.rows.take(cut)
                    rowsHere.forEachIndexed { i, row ->
                        item(row.key.toString()) {
                            var rowMenu by remember { mutableStateOf(false) }
                            Box {
                                SessionRow(rowsHere, i, muted = row.aside, longPress = { rowMenu = true }) {
                                    openSession(row.key)
                                }
                                RowMenu(
                                    rowMenu, { rowMenu = false }, row,
                                    aside = row.aside || row.item.aside == true,
                                    inheritsPin = run.key == "pinned" && row.depth > 0 && row.item.pinned != true,
                                    opened = openSession,
                                    delete = { deleting = row },
                                )
                            }
                        }
                        if (!settled) store.asks[row.key]?.firstOrNull()?.let { ask ->
                            item("ask-${row.key}") {
                                AskCard(row.key, ask, Modifier.padding(start = 16.dp, top = 2.dp, end = 16.dp, bottom = 12.dp))
                            }
                        }
                    }
                    }
                }
                if (shown < rows.size) item("more") { LaunchedEffect(Unit) { shown += PAGE }; Spacer(Modifier.height(1.dp)) }
            }
            if (empty) EmptyList(filter, addServer, openSettings)
        }
        }
    }
    deleting?.let { DeleteConfirm(it) { deleting = null } }
    renaming?.let { g ->
        AlertDialog(
            onDismissRequest = { renaming = null },
            title = { Text("Rename group") },
            text = { TextField(renameText, { renameText = it }, singleLine = true) },
            confirmButton = {
                TextButton(onClick = {
                    val name = renameText.trim()
                    scope.launch { store.renameProjectGroup(g.key, name.ifEmpty { null }) }
                    renaming = null
                }) { Text("Save") }
            },
            dismissButton = { TextButton(onClick = { renaming = null }) { Text("Cancel") } },
        )
    }
}

/** A project group's header (#453): chevron, label, its waiting work when shut, and the grip a reorder drags by. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun ProjectHeader(
    run: ProjectRun,
    folded: Boolean,
    waiting: Int,
    unread: Int = 0,
    dragging: Boolean,
    dragDy: Float,
    onToggle: () -> Unit,
    onRename: () -> Unit,
    onFrame: (Float) -> Unit,
    onDragChanged: (Float) -> Unit,
    onDragEnd: () -> Unit,
    onDragCancel: () -> Unit,
    onMoveStep: (Int) -> Unit,
    canUp: Boolean,
    canDown: Boolean,
) {
    var menu by remember { mutableStateOf(false) }
    Box(
        Modifier.fillMaxWidth().then(
            if (run.attached) Modifier.onGloballyPositioned { onFrame(it.boundsInRoot().center.y) } else Modifier
        )
    ) {
        Row(
            Modifier.fillMaxWidth().height(36.dp)
                .offset { IntOffset(0, if (dragging) dragDy.roundToInt() else 0) }
                .background(if (dragging) Wain.card else Color.Transparent)
                .combinedClickable(onClick = onToggle, onLongClick = { if (run.attached) menu = true })
                .padding(start = if (run.attached) 6.dp else 14.dp, end = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            if (run.attached) {
                Icon(
                    if (folded) Icons.AutoMirrored.Filled.KeyboardArrowRight else Icons.Filled.KeyboardArrowDown,
                    if (folded) "Expand ${run.label} group" else "Collapse ${run.label} group",
                    Modifier.size(18.dp), tint = Wain.secondary,
                )
            }
            Text(run.label, style = Wain.Font.footnoteStrong.copy(color = Wain.secondary), maxLines = 1)
            if (folded && waiting > 0) {
                Box(Modifier.size(8.dp).clip(CircleShape).background(Wain.accent))
                Text("$waiting waiting", style = Wain.Font.footnote.copy(color = Wain.tertiary))
            }
            if (folded && unread > 0) {
                Box(Modifier.size(8.dp).clip(CircleShape).background(Wain.add))
                Text("$unread unread", style = Wain.Font.footnote.copy(color = Wain.tertiary))
            }
            Spacer(Modifier.weight(1f))
            if (run.attached) {
                Box(
                    Modifier.size(20.dp).pointerInput(run.key) {
                        var total = 0f
                        detectDragGesturesAfterLongPress(
                            onDragStart = { total = 0f },
                            onDragEnd = onDragEnd,
                            onDragCancel = onDragCancel,
                        ) { change, amount ->
                            change.consume()
                            total += amount.y
                            onDragChanged(total)
                        }
                    },
                    contentAlignment = Alignment.Center,
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        repeat(3) {
                            Row(horizontalArrangement = Arrangement.spacedBy(3.dp)) {
                                repeat(2) { Box(Modifier.size(3.dp).clip(CircleShape).background(Wain.tertiary)) }
                            }
                        }
                    }
                }
            }
        }
        if (run.attached) {
            DropdownMenu(menu, { menu = false }, containerColor = Wain.raised) {
                DropdownMenuItem(
                    { Text(if (run.collapsed) "Expand group" else "Collapse group", style = Wain.Font.body) },
                    { menu = false; onToggle() },
                )
                DropdownMenuItem(
                    { Text("Rename…", style = Wain.Font.body) },
                    { menu = false; onRename() },
                )
                DropdownMenuItem(
                    { Text("Move up", style = Wain.Font.body) },
                    { menu = false; onMoveStep(-1) },
                    enabled = canUp,
                )
                DropdownMenuItem(
                    { Text("Move down", style = Wain.Font.body) },
                    { menu = false; onMoveStep(1) },
                    enabled = canDown,
                )
            }
        }
    }
}

@Composable
private fun ProjectStrip(names: List<String>, picked: String?, pick: (String?) -> Unit) {
    LazyRow(
        Modifier.fillMaxWidth().padding(top = 4.dp, bottom = 8.dp),
        contentPadding = PaddingValues(horizontal = 16.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        item { FilterPill("All", picked == null) { pick(null) } }
        items(names) { n -> FilterPill(n, picked == n) { pick(if (picked == n) null else n) } }
    }
}

/** One task: its rail mark, the elbows hanging it under its parent, its PR glyph, title and what it is doing. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun SessionRow(rows: List<ListRow>, i: Int, muted: Boolean, longPress: () -> Unit, onClick: () -> Unit) {
    val store = LocalStore.current
    val haptics = LocalHapticFeedback.current
    val row = rows[i]
    val item = row.item
    val mark = store.prMark(row.key, item)
    val asking = store.isAsking(row.key)
    val unread = item.status == "completed"
    val finished = item.finished == true && !item.busy
    val offline = store.offline(row.key.server)
    val running = item.busy && !asking && !offline
    val expanded = LocalDensity.current.fontScale >= 1.3f
    val contentAlpha = if (muted) 0.3f else 1f
    val state = listOfNotNull(
        "Needs attention".takeIf { asking },
        "Running".takeIf { running },
        "Finished".takeIf { finished },
        "unread replies".takeIf { unread },
        "Asleep".takeIf { item.sleeping == true },
    ).joinToString(", ")
    val status = if (state.isEmpty()) Modifier else Modifier.semantics { stateDescription = state }
    val title: @Composable (Modifier) -> Unit = { modifier ->
        Row(modifier.alpha(contentAlpha), verticalAlignment = Alignment.CenterVertically) {
            BellTitle(
                item.title.ifEmpty { "Untitled" }, store.chatSetting(row.key.server, row.key.id),
                Wain.Font.sessionTitle, Modifier.weight(1f, fill = false), maxLines = if (expanded) 2 else 1,
            )
            if (store.cloudMachine(row.key.server) != null) {
                Icon(Icons.Outlined.Cloud, "Cloud", Modifier.padding(start = 5.dp).size(14.dp), tint = Wain.tertiary)
            }
            if (item.sleeping == true) {
                Icon(Icons.Outlined.DarkMode, "Asleep", Modifier.padding(start = 5.dp).size(13.dp), tint = Wain.tertiary)
            }
        }
    }
    val details: @Composable () -> Unit = {
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
            if (finished || unread) Icon(Icons.Outlined.CheckCircle, null, Modifier.size(20.dp), tint = if (unread) Wain.add else Wain.secondary)
            Box(Modifier.alpha(contentAlpha), contentAlignment = Alignment.CenterEnd) {
                when {
                    offline -> Icon(Icons.Outlined.WifiOff, "Server offline", Modifier.size(15.dp), tint = Wain.tertiary)
                    mark?.state == "OPEN" && mark.checksState == "RUNNING" -> ChecksSpinner()
                    running -> Orb(OrbKind.Working)
                    else -> Unit
                }
            }
        }
    }
    Box(
        Modifier
            .fillMaxWidth()
            .padding(horizontal = 8.dp)
            .clip(RoundedCornerShape(Wain.Radius.md))
            .then(status)
            .combinedClickable(onClick = onClick, onLongClick = {
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                longPress()
            }),
    ) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 60.dp).padding(end = 12.dp),
            verticalAlignment = if (expanded) Alignment.Top else Alignment.CenterVertically,
        ) {
            Column(
                Modifier.padding(top = if (expanded) 12.dp else 0.dp).size(14.dp, 24.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterVertically),
            ) {
                if (asking) Box(Modifier.size(2.5.dp, 12.dp).clip(CircleShape).background(Wain.mark))
            }
            Spacer(Modifier.width(24.dp * row.depth))
            mark?.let {
                Box(Modifier.padding(top = if (expanded) 16.dp else 0.dp, end = 6.dp).alpha(contentAlpha)) { PrGlyph(it) }
            }
            if (expanded) {
                Column(Modifier.weight(1f).padding(vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    title(Modifier.fillMaxWidth())
                    details()
                }
            } else {
                title(Modifier.weight(1f))
                Spacer(Modifier.width(4.dp))
                details()
            }
        }
        if (row.depth > 0) {
            Elbows(rows, i, expanded, Modifier.matchParentSize().alpha(contentAlpha))
        }
    }
}

/** Rails span the measured row, including when a larger title wraps. */
@Composable
private fun Elbows(rows: List<ListRow>, i: Int, expanded: Boolean, modifier: Modifier) {
    val depth = rows[i].depth
    Canvas(modifier) {
        val center = if (expanded) 24.dp.toPx() else size.height / 2
        val bend = center - 10.dp.toPx()
        val stroke = Stroke(1.2.dp.toPx(), cap = StrokeCap.Round)
        for (level in 0 until depth) {
            val x = (20 + 24 * level).dp.toPx()
            val continues = runsOn(rows, i, level)
            if (continues) drawLine(Wain.connector, Offset(x, 0f), Offset(x, size.height), stroke.width, StrokeCap.Round)
            if (level == depth - 1) {
                val path = Path().apply {
                    moveTo(x, if (continues) bend else 0f)
                    lineTo(x, bend)
                    quadraticTo(x, center, x + 10.dp.toPx(), center)
                    lineTo(x + 14.dp.toPx(), center)
                }
                drawPath(path, Wain.connector, style = stroke)
            }
        }
    }
}

/** An empty list is the whole screen: connect a server, connecting, can't reach, no tasks yet. */
@Composable
private fun EmptyList(filter: String?, addServer: (Boolean) -> Unit, openSettings: (String?) -> Unit) {
    val store = LocalStore.current
    val live = store.live
    val read = live.any { store.read(it.id) || store.known(it.id) }
    when {
        store.servers.isEmpty() -> EmptyScreen(EmptyArtKind.Connect, "Connect a server", "Pair with a machine running Wain.") {
            CapsuleButton("Scan QR code", light = true, icon = { Icon(Icons.Outlined.QrCodeScanner, null, tint = Wain.page) }) { addServer(true) }
            CapsuleButton("Enter an address") { addServer(false) }
        }
        live.isEmpty() -> EmptyScreen(EmptyArtKind.Connect, "Every server is off", "Turn one back on in Settings to see its tasks.") {
            CapsuleButton("Open Settings") { openSettings(null) }
        }
        live.none { store.serverState[it.id] == ConnState.Connected } || !read -> {
            val trouble = live.firstNotNullOfOrNull { s -> store.health(s.id)?.takeIf { !it.working }?.let { s to it } }
            when {
                live.all { store.serverState[it.id].let { s -> s == null || s == ConnState.Connecting(0) } } ->
                    EmptyScreen(EmptyArtKind.Connecting, "Connecting", live.joinToString(", ") { it.name })
                !store.online -> EmptyScreen(EmptyArtKind.Unreachable, "You're offline", "Tasks keep running on their servers.")
                trouble != null -> {
                    val (s, h) = trouble
                    val message = h.detail ?: (h.until?.let { "${countdown(it)}. " }.orEmpty() + "Check that it's awake and online.")
                    EmptyScreen(EmptyArtKind.Unreachable, h.title, message) {
                        if (h.action == Health.Action.Fix) CapsuleButton("Fix") { openSettings(s.id) }
                        else CapsuleButton("Retry now") { store.retry(s.id) }
                    }
                }
                else -> EmptyScreen(EmptyArtKind.Connecting, "Connecting", live.joinToString(", ") { it.name })
            }
        }
        else -> {
            val today = store.runs(filter, settled = true).flatMap { it.rows }.mapNotNull { r -> parseDate(r.item.modified)?.let { r to it } }
                .filter { isToday(it.second) }
            val last = today.maxByOrNull { it.second }
            when {
                last != null -> EmptyScreen({ SettledStack(last.first.item.title, shortAge(last.second)) }, "All clear",
                    if (today.size == 1) "1 settled today." else "${today.size} settled today.")
                filter != null -> EmptyScreen(EmptyArtKind.Project, "Nothing in $filter", "Tap New task to start one.")
                else -> EmptyScreen(EmptyArtKind.Tasks, "No tasks yet", "Tap New task to start one.")
            }
        }
    }
}

private fun isToday(ms: Long?): Boolean {
    ms ?: return false
    val a = Calendar.getInstance().apply { timeInMillis = ms }
    val b = Calendar.getInstance()
    return a.get(Calendar.YEAR) == b.get(Calendar.YEAR) && a.get(Calendar.DAY_OF_YEAR) == b.get(Calendar.DAY_OF_YEAR)
}

@Composable
fun CapsuleButton(label: String, light: Boolean = false, icon: (@Composable () -> Unit)? = null, onClick: () -> Unit) {
    Row(
        Modifier
            .fillMaxWidth()
            .height(50.dp)
            .clip(CircleShape)
            .background(if (light) Wain.text else Wain.raised)
            .clickable(onClick = onClick),
        horizontalArrangement = Arrangement.Center,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        icon?.let { it(); Spacer(Modifier.width(8.dp)) }
        Text(label, style = Wain.Font.headline.copy(color = if (light) Wain.page else Wain.text))
    }
}

@Composable
fun EmptyScreen(art: EmptyArtKind, title: String, message: String, actions: (@Composable () -> Unit)? = null) =
    EmptyScreen({ EmptyArt(art) }, title, message, actions)

@Composable
fun EmptyScreen(art: @Composable () -> Unit, title: String, message: String, actions: (@Composable () -> Unit)? = null) {
    Column(
        Modifier.fillMaxSize().padding(horizontal = 40.dp).padding(bottom = 140.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.Center,
    ) {
        art()
        Spacer(Modifier.height(28.dp))
        Text(title, style = Wain.Font.title, textAlign = TextAlign.Center)
        Spacer(Modifier.height(8.dp))
        Text(message, Modifier.widthIn(max = 280.dp), style = Wain.Font.subhead.copy(color = Wain.secondary), textAlign = TextAlign.Center)
        actions?.let {
            Spacer(Modifier.height(28.dp))
            Column(Modifier.widthIn(max = 280.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) { it() }
        }
    }
}

enum class EmptyArtKind { Connect, Connecting, Unreachable, Tasks, Project }

/** The empty screens' drawing: a server block, a link to a stack of bars, in the iOS app's measures. */
@Composable
fun EmptyArt(kind: EmptyArtKind) {
    val t = rememberInfiniteTransition(label = "art")
    val head by t.animateFloat(0f, 1f, infiniteRepeatable(tween(1600, easing = LinearEasing)), label = "head")
    Canvas(Modifier.size(180.dp, 120.dp)) {
        val s = density
        fun r(x: Float, y: Float, w: Float, h: Float, c: Color) = drawRect(c, Offset(x * s, y * s), Size(w * s, h * s))
        val link = Color(0xFFC3C5FF)
        r(0f, 30f, 30f, 60f, Color(0xFF1612F8))
        r(0f, 60f, 30f, 30f, Color(0xFF0C0C9E))
        val bars = when (kind) {
            EmptyArtKind.Tasks -> (0..8).map { 33f + it * 6 } + (0..8).map { 99f + it * 6 }
            EmptyArtKind.Project -> emptyList()
            else -> (0..9).map { 121f + it * 6 }
        }
        bars.forEachIndexed { i, x ->
            val lit = kind == EmptyArtKind.Connecting && i < 3
            r(x, 30f, 1.5f, 60f, if (lit) Color(0xFF4A46FF).copy(alpha = listOf(1f, 0.7f, 0.4f)[i]) else Wain.tile)
        }
        when (kind) {
            EmptyArtKind.Connect -> drawLine(link.copy(alpha = 0.6f), Offset(30 * s, 60 * s), Offset(120 * s, 60 * s), s,
                pathEffect = PathEffect.dashPathEffect(floatArrayOf(3 * s, 5 * s)))
            EmptyArtKind.Connecting -> {
                val x = 30 + 90 * head
                drawLine(link.copy(alpha = 0.8f), Offset(30 * s, 60 * s), Offset(x * s, 60 * s), s)
                drawLine(link.copy(alpha = 0.4f), Offset(x * s, 60 * s), Offset(120 * s, 60 * s), s,
                    pathEffect = PathEffect.dashPathEffect(floatArrayOf(3 * s, 5 * s), (x - 30) * s))
                r(x - 3, 57f, 6f, 6f, Color(0xFF2D29FF))
            }
            EmptyArtKind.Unreachable -> {
                drawLine(link, Offset(30 * s, 60 * s), Offset(66 * s, 60 * s), s)
                drawLine(link, Offset(94 * s, 60 * s), Offset(120 * s, 60 * s), s)
                drawLine(Wain.destructive, Offset(75 * s, 55 * s), Offset(85 * s, 65 * s), 1.5f * s, StrokeCap.Square)
                drawLine(Wain.destructive, Offset(85 * s, 55 * s), Offset(75 * s, 65 * s), 1.5f * s, StrokeCap.Square)
            }
            EmptyArtKind.Tasks, EmptyArtKind.Project -> {
                r(89.25f, 15f, 1.5f, 90f, Color(0xFF4A46FF))
                r(88f, 11f, 4f, 4f, Wain.text)
            }
        }
        if (kind != EmptyArtKind.Tasks && kind != EmptyArtKind.Project) {
            r(28f, 58f, 4f, 4f, Wain.text)
            r(118f, 58f, 4f, 4f, Wain.text)
        }
    }
}

/** A saved draft: its first line and when it was saved, opening into the dock. */
@Composable
private fun DraftRow(d: DraftItem, open: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 8.dp).clip(RoundedCornerShape(Wain.Radius.md)).clickable(onClick = open)
            .height(44.dp).padding(start = 14.dp, end = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(d.title.ifEmpty { "Untitled" }, Modifier.weight(1f), style = Wain.Font.body.copy(color = Wain.text.copy(alpha = 0.88f)),
            maxLines = 1, overflow = TextOverflow.Ellipsis)
        parseDate(d.created)?.let { Text(shortAge(it), style = Wain.Font.footnote.copy(color = Wain.tertiary)) }
    }
}
