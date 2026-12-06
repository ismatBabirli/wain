package com.wainhq.wain.ui

import com.wainhq.wain.store.chatSetting
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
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
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.outlined.Checklist
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import com.wainhq.wain.store.stalls
import com.wainhq.wain.store.judgedStalls
import androidx.compose.foundation.layout.offset
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.sp
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInWindow
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import com.wainhq.wain.model.BotItem
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.model.cardAsks
import com.wainhq.wain.model.leadsCard
import com.wainhq.wain.model.Shot
import com.wainhq.wain.model.CloudBots
import com.wainhq.wain.model.botItems
import com.wainhq.wain.model.withCloudLine
import com.wainhq.wain.store.cloudMachine
import com.wainhq.wain.store.isCloudBot
import com.wainhq.wain.store.loadCloudMachines
import com.wainhq.wain.model.groupKey
import com.wainhq.wain.model.botRows
import com.wainhq.wain.model.botShots
import com.wainhq.wain.model.currentTool
import com.wainhq.wain.model.inReviewTurn
import com.wainhq.wain.model.plural
import com.wainhq.wain.model.unreadStart
import com.wainhq.wain.store.botChat
import com.wainhq.wain.store.botTasks
import com.wainhq.wain.store.hiddenAsks
import com.wainhq.wain.wire.Bot
import com.wainhq.wain.wire.ImageRef
import com.wainhq.wain.wire.Payload
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * A bot's chat: the conversation across its sessions, a line where it started or messaged a task,
 * merge cards, lessons, and a time label wherever 15 minutes passed between rows. iOS's bot half
 * of `TranscriptView`. `opened` is any session of the chat: an agent switch moves the reply to a
 * newer one, which the screen follows.
 */
@Composable
fun BotChatScreen(
    opened: SessionKey, bot: Bot, back: () -> Unit, openTask: (SessionKey) -> Unit, openSession: (SessionKey) -> Unit,
    openRoutines: () -> Unit = {}, openSettings: (String) -> Unit,
) {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    val chat = store.botChat(opened.server, bot)
    val key = chat.lastOrNull() ?: opened
    val item = store.items[key]
    val busy = item?.busy == true
    val transcript = store.transcripts[key]
    val tasks = store.botTasks(chat)
    // Set-aside tasks are listed but not counted, as on the Tasks sheet and the desktop.
    val taskCount = tasks.count { store.items[it]?.aside != true }
    val asks = store.asks[key].orEmpty()
    val taskAsks = store.hiddenAsks(tasks)
    val queued = store.queued[key].orEmpty()
    val running = store.tasks[key].orEmpty()
    var showingTasks by remember { mutableStateOf(false) }
    var assistTop by remember { mutableFloatStateOf(0f) }
    var editing by remember { mutableStateOf(false) }
    var gallery by remember { mutableStateOf<Pair<List<Shot>, Int>?>(null) }

    // The sessions on screen, oldest first: this one, and the earlier ones an agent switch left,
    // each drawn once the one after it is read back to its start and it is held (`drawnSegments`).
    val segments = run {
        val i = chat.indexOf(key)
        if (i < 0) return@run listOf(key)
        var start = i
        while (start > 0 && store.transcripts[chat[start]]?.olderBefore == null && store.transcripts[chat[start]] != null &&
            store.transcripts[chat[start - 1]] != null) start--
        chat.subList(start, i + 1)
    }
    val hidden = chat.indexOf(segments[0]).let { if (it > 0) chat[it - 1] else null }
    val complete = store.transcripts[segments[0]]?.olderBefore == null && hidden == null
    // An agent switch draws nothing between them: the reader just picked the agent (#1417).
    val runs = store.items.filter { (k, v) -> k.server == key.server && v.routineRun != null }.keys.map { it.id }.toSet()
    // A bot on its own Cloud machine (#258): its listing names its org, and carries the one line
    // a paused or deleted machine can't post itself, added at the foot.
    val onCloud = store.isCloudBot(key.server)
    val cloudId = store.cloudMachine(key.server)?.takeIf { onCloud }
    LaunchedEffect(cloudId) { if (cloudId != null) store.loadCloudMachines(store.servers.firstOrNull { it.id == key.server }?.via?.parent) }
    val cloudMachine = cloudId?.let { store.cloud.machines[it] }
    val items = withCloudLine(segments.flatMap { botItems(store.transcripts[it]?.events.orEmpty(), runs) }, cloudMachine)
    val rows = botRows(items)

    // Where unread replies begin, settled once so reading the chat never moves it.
    var openedUnread by remember { mutableStateOf(false) }
    var upTo by remember { mutableStateOf<String?>(null) }
    var newFrom by remember { mutableStateOf<com.wainhq.wain.model.Unread?>(null) }
    // Opened from a push or anywhere else outside the list, so back finds its group open.
    LaunchedEffect(bot.id) { groupKey(bot.group)?.let { store.collapseGroup(it, false) } }
    LaunchedEffect(key) {
        val unread = store.items[key]?.status == "completed"
        store.open(key)
        openedUnread = unread
    }
    // A reply that lands while the chat is on screen is read, or coming back to it would draw NEW over it.
    // Composed after the open above, which has already noted whether the chat opened unread.
    LaunchedEffect(item?.status) { if (item?.status == "completed") store.open(key) }
    LaunchedEffect(openedUnread, items.size, complete) {
        if (!openedUnread || newFrom != null) return@LaunchedEffect
        // Taken once the open's read landed, never off the cache alone: replies it brings count as unread.
        if (upTo == null) upTo = items.lastOrNull()?.id ?: return@LaunchedEffect
        unreadStart(items, upTo!!, complete)?.let { newFrom = it }
    }

    val list = rememberLazyListState()
    // Saved with the list's place, so coming back from a page opened over the chat lands where it was left.
    var follow by rememberSaveable { mutableStateOf(true) }
    var sent by rememberSaveable { mutableStateOf(store.sends[key]) }
    val slack = with(LocalDensity.current) { 40.dp.toPx() }
    LaunchedEffect(list) {
        snapshotFlow { Triple(list.isScrollInProgress, list.firstVisibleItemIndex, list.firstVisibleItemScrollOffset) }.collect { (scrolling, i, off) ->
            if (scrolling) follow = i == 0 && off < slack
        }
    }
    val newest = listOf(transcript?.events?.lastOrNull()?.id, asks.size + taskAsks.size, busy, queued.size)
    LaunchedEffect(newest) { if (follow) list.scrollToItem(0) }
    LaunchedEffect(store.sends[key]) {
        if (store.sends[key] == sent) return@LaunchedEffect
        sent = store.sends[key]
        follow = true
        list.scrollToItem(0)
    }
    LaunchedEffect(key) {
        delay(500); if (follow) list.scrollToItem(0)
    }

    CompositionLocalProvider(
        LocalImageServer provides key.server,
        LocalCallSession provides key,
        LocalChatList provides list,
        LocalOpenImage provides { ref: ImageRef ->
            val shots = botShots(items, ref) ?: listOf(Shot(ref, "Image", ref.path ?: ref.url))
            gallery = shots to shots.indexOfFirst { it.ref == ref }.coerceAtLeast(0)
        },
    ) {
        Box(Modifier.fillMaxSize()) {
            Column(Modifier.fillMaxSize().background(Wain.page).statusBarsPadding().navigationBarsPadding().imePadding()) {
                Row(Modifier.fillMaxWidth().height(64.dp).padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    IconButton(back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back", tint = Wain.text) }
                    // The face edits the bot; the name and its line open the Tasks sheet, as the button does.
                    BotFace(bot, 36.dp, Modifier.clip(CircleShape).clickable(onClickLabel = "Edit bot") { editing = true })
                    val machine = if (store.connection(key.server)?.welcome?.macApp == true) "This Mac" else store.name(key.server)
                    Column(Modifier.weight(1f).clip(RoundedCornerShape(Wain.Radius.md)).clickable(onClickLabel = "Tasks") { showingTasks = true }
                        .padding(horizontal = 4.dp, vertical = 2.dp)) {
                        BellTitle(bot.name, store.chatSetting(key.server, key.id, bot.id), Wain.Font.body.copy(fontSize = 18.sp, lineHeight = 24.sp))
                        Text(if (onCloud) CloudBots.subtitle(cloudMachine) else "$machine · ${if (taskCount == 0) "No tasks" else plural(taskCount, "task")}",
                            style = Wain.Font.footnote.copy(fontSize = 12.sp, lineHeight = 16.sp, color = Wain.secondary), maxLines = 1)
                    }
                    // The list's long press, here too (#196's A1): a bot moves to a group from its chat.
                    BotGroupButton(key.server, bot)
                    // Yellow while one of its tasks waits on the reader, as the stall card below says.
                    val waiting = taskAsks.isNotEmpty() ||
                        (store.judgedStalls(key.server, bot.id, tasks, System.currentTimeMillis()) ?: store.stalls(tasks)).isNotEmpty()
                    Box(
                        Modifier.size(48.dp).clip(CircleShape).clickable { showingTasks = true }
                            .semantics { contentDescription = if (taskCount == 0) "Tasks" else "Tasks, $taskCount" },
                        contentAlignment = Alignment.Center,
                    ) {
                        Glyph24 { tasksGlyph(Wain.text, false) }
                        if (waiting) Box(Modifier.align(Alignment.TopEnd).offset(x = (-7).dp, y = 8.dp).size(13.dp).clip(CircleShape)
                            .background(Wain.page).padding(2.dp).clip(CircleShape).background(Wain.accent))
                    }
                }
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
                            item("stalls") { MaxWidth { StalledCard(key, bot.id, tasks, openTask) } }
                            // Answered by the task's own key, so the reply reaches its server, not this chat's.
                            taskAsks.filter { (k, e) -> leadsCard(store.asks[k].orEmpty(), e) }.reversed().forEach { (k, e) ->
                                item("task-ask-${e.slot}") {
                                    MaxWidth {
                                        // A secret card names its task inside it, on its asker row.
                                        if (e.payload is Payload.SecretRequested || e.payload is Payload.LoginRequested) AskCard(k, e, asker = store.secretSessionParty(k))
                                        else Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                            Text(store.items[k]?.title ?: "Task", Modifier.padding(start = 2.dp), style = Wain.Font.footnote.copy(color = Wain.secondary), maxLines = 1)
                                            AskCard(k, e)
                                        }
                                    }
                                }
                            }
                            cardAsks(asks).reversed().forEach { ask -> item("ask-${ask.slot}") { MaxWidth { AskCard(key, ask) } } }
                            item("status") {
                                MaxWidth {
                                    val events = transcript?.events.orEmpty()
                                    when {
                                        store.checking(key) -> CheckingLine()
                                        // A review's turn draws nothing, its orb included.
                                        busy -> if (!inReviewTurn(events)) OrbLine(OrbKind.Working, currentTool(events) ?: "Working")
                                        // A bot's runs list under its tasks, as on desktop.
                                        running.isNotEmpty() -> OrbLine(
                                            OrbKind.Background, "${plural(running.size, "background task")} running",
                                            Modifier.clickable { showingTasks = true },
                                        )
                                    }
                                }
                            }
                            if (transcript != null) store.transcriptErrors[key]?.let { err ->
                                item("refresh-error") {
                                    MaxWidth {
                                        Text("Couldn't load new messages. ${sentence(err)}", Modifier.clickable { store.retryLoad(key) }, style = Wain.Font.footnote.copy(color = Wain.secondary))
                                    }
                                }
                            }
                            queued.reversed().forEach { q -> item("queued-${q.id}") { MaxWidth { BotUserBubble(q.text) } } }
                            for (i in rows.indices.reversed()) item(rows[i].id) {
                                MaxWidth { BotChatRow(key, rows, i, items, newFrom?.at, openTask, openSession, openRoutines) }
                            }
                            if (transcript == null && !store.checking(key)) item("placeholder") {
                                MaxWidth {
                                    val err = store.transcriptErrors[key]
                                    if (err != null) Text("Couldn't load this chat. ${sentence(err)}", Modifier.clickable { store.retryLoad(key) }, style = Wain.Font.subhead.copy(color = Wain.secondary))
                                    else Box(Modifier.fillMaxWidth().heightIn(min = 200.dp), contentAlignment = Alignment.Center) {
                                        CircularProgressIndicator(Modifier.size(20.dp), color = Wain.secondary, strokeWidth = 2.dp)
                                    }
                                }
                            }
                            if (!complete && transcript != null) item("older") {
                                MaxWidth {
                                    val top = segments[0]
                                    Box(Modifier.fillMaxWidth().heightIn(min = 40.dp), contentAlignment = Alignment.Center) {
                                        if (top in store.olderLoading) CircularProgressIndicator(Modifier.size(20.dp), color = Wain.secondary, strokeWidth = 2.dp)
                                        else Text(
                                            if (store.olderErrors[top] != null) "Retry" else "Load earlier",
                                            Modifier.clip(RoundedCornerShape(Wain.Radius.sm)).background(Wain.card).clickable {
                                                // The page above, or past the top session's start, the session before it.
                                                if (store.transcripts[top]?.olderBefore != null) store.loadOlder(top)
                                                else hidden?.let { scope.launch { store.load(it) } }
                                            }.padding(horizontal = 12.dp, vertical = 8.dp),
                                            style = Wain.Font.footnoteStrong.copy(color = Wain.secondary),
                                        )
                                    }
                                }
                            }
                            item("top") { Spacer(Modifier.height(4.dp)) }
                        }
                    }
                    Box(Modifier.align(Alignment.TopCenter)) { SessionBanner(key.server) { openSettings(key.server) } }
                }
                if (item != null) CompositionLocalProvider(LocalAssistTop provides assistTop) { ReplyDock(key) }
            }
            gallery?.let { (shots, at) -> ImageViewer(shots, at) { gallery = null } }
        }
    }

    if (showingTasks) BotTasksSheet(key.server, bot, tasks, chat.asReversed(), openTask, openImages = { shots, at -> gallery = shots to at }) { showingTasks = false }
    if (editing) BotSheet(editing = key.server to bot, close = { editing = false })
}
