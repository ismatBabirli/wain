package com.wainhq.wain.ui

import com.wainhq.wain.store.chatSetting
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.fillMaxWidth as fill
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.Chat
import androidx.compose.material.icons.filled.Error
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.wainhq.wain.model.CloudText
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.model.cardAsks
import com.wainhq.wain.store.cloudMachine
import com.wainhq.wain.store.loadCloudMachines
import com.wainhq.wain.store.watchCloudPause
import com.wainhq.wain.model.TurnPrompt
import com.wainhq.wain.model.buildTurns
import com.wainhq.wain.model.plural
import com.wainhq.wain.wire.ImageRef
import com.wainhq.wain.store.cancelQueued
import kotlinx.coroutines.delay

/** One task's transcript, live, with the reply dock at its foot. */
@Composable
fun TranscriptScreen(key: SessionKey, back: () -> Unit, openChanges: () -> Unit = {}, openSettings: (String) -> Unit) {
    val store = LocalStore.current
    val item = store.items[key]
    val transcript = store.transcripts[key]
    val busy = item?.busy == true
    val turns = remember(transcript, busy) { transcript?.let { buildTurns(it.events, busy) }.orEmpty() }
    val asks = store.asks[key].orEmpty()
    val queued = store.queued[key].orEmpty()
    val tasks = store.tasks[key].orEmpty()
    var gallery by remember { mutableStateOf<Pair<List<com.wainhq.wain.model.Shot>, Int>?>(null) }
    // The runs sheet, on the run a subagent row opened it on; a subagent's own chat over the transcript.
    var runs by remember { mutableStateOf<String?>(null) }
    var showingRuns by remember { mutableStateOf(false) }
    var subagent by remember { mutableStateOf<String?>(null) }
    // The list the title bar's button opens, and what it opens: App draws the terminal (#271).
    var listing by remember { mutableStateOf(false) }
    val showing = store.terminals.shown?.first == key
    val show = { id: String -> store.terminals.shown = key to id }
    // The reader's own terminals only (#425): a background run's needs-you is
    // raised by its chat card, never by opening its screen itself.
    val needsYou = store.terminals.list(key).firstOrNull { it.needsYou && !it.background }?.id
    var assistTop by remember { mutableFloatStateOf(0f) }
    // One take-back at a time: a second tap before the answer would take the next prompt back too.
    var cancelling by remember(key) { mutableStateOf(false) }

    LaunchedEffect(key) { store.open(key) }
    // A password the agent's command asks for opens its terminal once (board 24); closing it keeps it closed.
    LaunchedEffect(needsYou) {
        if (needsYou != null && store.bot(key) == null && !showing && !listing && store.terminals.raised.add(needsYou)) show(needsYou)
    }

    val list = rememberLazyListState()
    // Pinned while within 40dp of the end; only the reader's own scroll moves it.
    // Saved with the list's place, so coming back from a page opened over the chat lands where it was left.
    var follow by rememberSaveable { mutableStateOf(true) }
    var sent by rememberSaveable { mutableStateOf(store.sends[key]) }
    val slack = with(LocalDensity.current) { 40.dp.toPx() }
    LaunchedEffect(list) {
        snapshotFlow { Triple(list.isScrollInProgress, list.firstVisibleItemIndex, list.firstVisibleItemScrollOffset) }.collect { (scrolling, i, off) ->
            if (scrolling) follow = i == 0 && off < slack
        }
    }
    val newest = listOf(turns.lastOrNull()?.id, turns.lastOrNull()?.work?.lastOrNull()?.newestId, turns.lastOrNull()?.completed, asks.size, busy, queued.size, tasks.size)
    LaunchedEffect(newest) { if (follow) list.scrollToItem(0) }
    LaunchedEffect(store.sends[key]) {
        if (store.sends[key] == sent) return@LaunchedEffect
        sent = store.sends[key]
        follow = true
        list.scrollToItem(0)
    }
    // An open sometimes settles before its last rows measure; once more after they have.
    LaunchedEffect(key) {
        delay(500); if (follow) list.scrollToItem(0)
        delay(500); if (follow) list.scrollToItem(0)
    }

    CompositionLocalProvider(
        LocalImageServer provides key.server,
        LocalCallSession provides key,
        LocalChatList provides list,
        LocalOpenRun provides { id: String ->
            val run = store.runsOf(key).firstOrNull { it.id == id }
            when {
                run == null -> false
                run.chat && !run.locked -> { subagent = id; true }
                else -> { runs = id; showingRuns = true; true }
            }
        },
        LocalOpenTerminal provides (if (store.bot(key) == null) show else null),
        LocalOpenImage provides { ref: ImageRef ->
            val shots = shotsOf(turns, ref) ?: listOf(com.wainhq.wain.model.Shot(ref, "Image", ref.path ?: ref.url))
            gallery = shots to shots.indexOfFirst { it.ref == ref }.coerceAtLeast(0)
        },
    ) {
        Box(Modifier.fillMaxSize()) {
        Column(Modifier.fillMaxSize().background(Wain.page).statusBarsPadding().navigationBarsPadding().imePadding()) {
            TitleBar(key, back, openChanges) { listing = true }
            Box(Modifier.weight(1f).onGloballyPositioned { assistTop = it.positionInWindow().y }) {
                SelectionContainer {
                    LazyColumn(
                        Modifier.fillMaxSize(),
                        state = list,
                        reverseLayout = true,
                        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
                        verticalArrangement = Arrangement.spacedBy(28.dp, Alignment.Bottom),
                    ) {
                        // Built bottom up: the list is reversed, so it rests on its newest row.
                                                cardAsks(asks).forEach { ask -> item("ask-${ask.slot}") { MaxWidth { AskCard(key, ask) } } }
                        store.cloudMachine(key.server)?.let { CloudText.paused(store.cloud.machines[it]) }?.let { paused ->
                            item("cloud-paused") { MaxWidth { CloudPausedLine(paused) } }
                        }
                        item("status") {
                            MaxWidth {
                                when {
                                    store.checking(key) -> CheckingLine()
                                    busy -> WorkingLine()
                                    tasks.isNotEmpty() -> OrbLine(OrbKind.Background, "${plural(tasks.size, "background task")} running",
                                        Modifier.clickable { runs = null; showingRuns = true })
                                }
                            }
                        }
                        if (transcript != null) store.transcriptErrors[key]?.let { err ->
                            item("refresh-error") { MaxWidth { RefreshError(err) { store.retryLoad(key) } } }
                        }
                        queued.reversed().forEach { q ->
                            val cancel = if (q != queued.last() || cancelling) null else ({
                                cancelling = true
                                store.cancelQueued(key) { cancelling = false }
                                Unit
                            })
                            item("queued-${q.id}") { MaxWidth { UserBubble(TurnPrompt(q.text, null, emptyList()), queued = true, cancel = cancel) } }
                        }
                        turns.reversed().forEach { t -> item(t.id) { MaxWidth { TurnView(t) } } }
                        if (!store.checking(key)) placeholder(key, transcript == null, turns.isEmpty() && !busy && queued.isEmpty())
                        if (transcript?.olderBefore != null) item("older") { MaxWidth { Older(key) } }
                    }
                }
                Box(Modifier.align(Alignment.TopCenter)) { SessionBanner(key.server) { openSettings(key.server) } }
            }
            // Asleep (#396): no dock — reading must not wake it. The wake bar stands where the dock would.
            CompositionLocalProvider(LocalAssistTop provides assistTop) {
                Column {
                    if (store.bot(key) == null) TerminalNeedsYouCards(key) { show(it) }
                    if (store.items[key]?.sleeping == true) AsleepBar(key) else ReplyDock(key)
                }
            }
        }
        subagent?.let { SubagentChat(key, it) { subagent = null } }
        gallery?.let { (shots, at) -> ImageViewer(shots, at) { gallery = null } }
        if (showingRuns) RunsSheet(key, runs, openChat = { showingRuns = false; subagent = it }) { showingRuns = false }
        if (listing) TerminalListSheet(key, null, pick = { listing = false; show(it) }) { listing = false }
        }
    }
}

private fun LazyListScope.placeholder(key: SessionKey, nothingHeld: Boolean, empty: Boolean) {
    item("placeholder") {
        val store = LocalStore.current
        val err = store.transcriptErrors[key]
        when {
            nothingHeld && err != null -> Column(Modifier.fill().heightIn(min = 420.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
                Text("Couldn't load this session", style = Wain.Font.title)
                Text(sentence(err), Modifier.padding(top = 8.dp), style = Wain.Font.subhead.copy(color = Wain.secondary))
                Text("Try again", Modifier.padding(top = 16.dp).clip(RoundedCornerShape(Wain.Radius.md)).background(Wain.raised)
                    .clickable { store.retryLoad(key) }.padding(horizontal = 16.dp, vertical = 10.dp), style = Wain.Font.headline)
            }
            nothingHeld -> MaxWidth { Skeleton() }
            empty -> Column(Modifier.fill().heightIn(min = 420.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
                Icon(Icons.AutoMirrored.Outlined.Chat, null, Modifier.size(32.dp), tint = Wain.tertiary)
                Text("No messages yet", Modifier.padding(top = 8.dp), style = Wain.Font.title)
                Text("Send one to start this session.", Modifier.padding(top = 8.dp), style = Wain.Font.subhead.copy(color = Wain.secondary))
            }
        }
    }
}

/** Two fake turns, shimmering, while the first read is out. */
@Composable
private fun Skeleton() {
    Column(verticalArrangement = Arrangement.spacedBy(28.dp)) {
        for ((prompt, bars) in listOf(180 to listOf(1f, 0.92f, 0.6f), 120 to listOf(0.85f, 1f, 0.95f, 0.4f))) {
            Column(Modifier.shimmer(), verticalArrangement = Arrangement.spacedBy(14.dp)) {
                Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.CenterEnd) {
                    Box(Modifier.size(prompt.dp, 40.dp).clip(RoundedCornerShape(Wain.Radius.xl)).background(Wain.raised))
                }
                Box(Modifier.fillMaxWidth(0.4f).height(12.dp).clip(RoundedCornerShape(6.dp)).background(Wain.raised.copy(alpha = 0.6f)))
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    for (w in bars) Box(Modifier.fillMaxWidth(w).height(12.dp).clip(RoundedCornerShape(6.dp)).background(Wain.raised))
                }
            }
        }
    }
}

/** "Load earlier": never automatic, so the screen never jumps under a reader mid-sentence. */
@Composable
private fun Older(key: SessionKey) {
    val store = LocalStore.current
    val err = store.olderErrors[key]
    Column(Modifier.fillMaxWidth().heightIn(min = 40.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
        err?.let { Text("Couldn't load earlier messages. $it", style = Wain.Font.footnote.copy(color = Wain.secondary)) }
        if (key in store.olderLoading) CircularProgressIndicator(Modifier.size(20.dp), color = Wain.secondary, strokeWidth = 2.dp)
        else Text(
            if (err != null) "Retry" else "Load earlier",
            Modifier.clip(RoundedCornerShape(Wain.Radius.sm)).background(Wain.card).clickable { store.loadOlder(key) }.padding(horizontal = 12.dp, vertical = 8.dp),
            style = Wain.Font.footnoteStrong.copy(color = Wain.secondary),
        )
    }
}

@Composable
private fun RefreshError(err: String, retry: () -> Unit) {
    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
        Icon(Icons.Filled.Error, null, Modifier.size(14.dp), tint = Wain.destructive)
        Text("Couldn't load new messages. $err", Modifier.weight(1f, fill = false), style = Wain.Font.footnote.copy(color = Wain.secondary))
        Text("Retry", Modifier.clickable(onClick = retry), style = Wain.Font.footnote)
    }
}

/** The title, then the project and the machine it runs on — never the branch. */
@Composable
private fun TitleBar(key: SessionKey, back: () -> Unit, openChanges: () -> Unit, openTerminals: () -> Unit) {
    val store = LocalStore.current
    val item = store.items[key]
    Row(Modifier.fillMaxWidth().height(56.dp).padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        IconButton(back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back", tint = Wain.text) }
        Column(Modifier.weight(1f)) {
            BellTitle(item?.title?.ifEmpty { "Untitled" } ?: "", store.chatSetting(key.server, key.id, store.bot(key)?.id), Wain.Font.headline)
            val machine = store.cloudMachine(key.server)
            // A Cloud task names its machine's state, never an offline mark; the line opens the machine.
            if (machine != null) {
                var sheet by remember { mutableStateOf(false) }
                val trigger = remember { FocusRequester() }
                val parent = store.servers.firstOrNull { it.id == key.server }?.via?.parent
                LaunchedEffect(machine) {
                    store.loadCloudMachines(parent)
                    store.watchCloudPause(key, machine, parent)
                }
                val m = store.cloud.machines[machine]
                val word = CloudText.state(m, store.cloud.waking[machine])
                CloudLine(word, failed = m?.unreachable != null && m.phase != "deleted",
                    boat = m?.host == "boat", modifier = Modifier.focusRequester(trigger).clip(RoundedCornerShape(6.dp))
                        .clickable { sheet = true }.semantics { contentDescription = "Cloud machine, $word" }.testTag("cloudMachine"))
                if (sheet) CloudMachineSheet(machine, key) { sheet = false; trigger.requestFocus() }
            } else Row(verticalAlignment = Alignment.CenterVertically) {
                if (item != null) {
                    Icon(Icons.Filled.Folder, null, Modifier.size(11.dp), tint = Wain.tertiary)
                    Text(" ${item.project}", style = Wain.Font.footnote.copy(color = Wain.tertiary), maxLines = 1)
                    Box(Modifier.width(10.dp))
                }
                Icon(Icons.Outlined.Dns, null, Modifier.size(11.dp), tint = Wain.tertiary)
                Text(" ${store.name(key.server)}", style = Wain.Font.footnote.copy(color = Wain.tertiary), maxLines = 1)
            }
        }
        // A bot's folder holds notes, not work, and runs no dev server: none of these in its chat.
        if (store.bot(key) == null) {
            ChangesButton(openChanges)
            PrButton(key)
            var servers by remember { mutableStateOf(false) }
            IconButton({ servers = true }) { Icon(Icons.Outlined.Language, "Local servers", tint = Wain.text) }
            if (servers) LocalServersSheet(key) { servers = false }
            TerminalsButton(key, openTerminals)
        }
    }
}
