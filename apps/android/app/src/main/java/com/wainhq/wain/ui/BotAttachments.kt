package com.wainhq.wain.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Sync
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.wainhq.wain.model.Attachment
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.model.Shot
import com.wainhq.wain.model.attachments
import com.wainhq.wain.model.matching
import com.wainhq.wain.model.mixed
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.store.Store
import com.wainhq.wain.wire.AgentEvent
import com.wainhq.wain.wire.Payload
import com.wainhq.wain.wire.get
import com.wainhq.wain.wire.jsonOf
import com.wainhq.wain.wire.long
import com.wainhq.wain.wire.parseDate
import com.wainhq.wain.wire.shortAge
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

// A bot's attachments in its Tasks sheet: iOS's BotAttachments (BotMore.swift), the desktop's AttachmentsPanel.tsx.

/** How many the list opens on, and how many each Load more adds. */
private const val PAGE = 10

/** Past any log's end, and under 1e15 so it travels as a plain integer: the server reads from the file's end. */
private const val END = 999_999_999_999_999L

/**
 * Every picture and recording in a bot's chat, read back a page at a time through
 * `list_attachments`, newest session first. Held above the section so stepping into a recording
 * and back finds the list, its filter and how far it was read as they were.
 */
@Stable
class BotAttachmentsModel(private val store: Store, val server: String, private val chat: List<SessionKey>) {
    var items by mutableStateOf(listOf<Attachment>())
        private set
    /** `true` the reader's, `false` the agent's, null both. */
    var filter by mutableStateOf<Boolean?>(null)
    /** How many rows show: a page holds whole turns, so a read can bring more than asked. */
    var count by mutableIntStateOf(PAGE)
        private set
    var loading by mutableStateOf(false)
        private set
    var failed by mutableStateOf(false)
        private set
    /** Per session, where its next page ends; absent reads from the end. */
    private val cursors = mutableMapOf<String, Long>()
    /** Sessions read to their start. */
    private var done by mutableStateOf(setOf<String>())
    /** The first page is in, so a new message reads only the newest one again. */
    var loaded by mutableStateOf(false)
        private set
    /** A read is running or the first has yet to start: the section says Loading rather than None. */
    val busy: Boolean get() = loading || !loaded && !failed

    val more: Boolean get() = matching(items, filter).size > count || chat.any { it.id !in done }

    /** Reads back, newest session first, until [count] rows match the filter or every log is read. */
    suspend fun fill() {
        if (loading) return
        if (chat.isEmpty()) { loaded = true; return }
        loading = true
        failed = false
        try {
            for (key in chat) {
                while (matching(items, filter).size < count && key.id !in done) {
                    val (events, older) = page(key, cursors[key.id] ?: END)
                    val seen = items.map { it.id }.toSet()
                    items = items + read(key, events).filter { it.id !in seen }
                    if (older != null) cursors[key.id] = older else done = done + key.id
                }
                if (matching(items, filter).size >= count) break
            }
            loaded = true
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            failed = true
        } finally {
            loading = false
        }
    }

    /** What arrived since the list was read: the newest session's newest page, ahead of the rest. */
    suspend fun refresh() {
        if (!loaded) return fill()
        val key = chat.firstOrNull() ?: return
        if (loading) return
        val (events, _) = try { page(key, END) } catch (e: CancellationException) { throw e } catch (e: Exception) { return }
        val seen = items.map { it.id }.toSet()
        val fresh = read(key, events).filter { it.id !in seen }
        items = fresh + items
        count += fresh.size
    }

    /** Load more, or a retry of the page that failed rather than asking for one more. */
    suspend fun loadMore() {
        if (!failed) count += PAGE
        fill()
    }

    /** The media lines written before `before`, and where the page above them ends; null at the log's start. */
    private suspend fun page(key: SessionKey, before: Long): Pair<List<AgentEvent>, Long?> {
        val reply = store.call(key.server, "list_attachments", jsonOf("sessionId" to key.id, "before" to before, "limit" to PAGE))
        return AgentEvent.list(reply["events"]) to reply["olderBefore"].long
    }

    /** The page's media, the held chat's events naming the files a call read, and the calls behind its pictures. */
    private suspend fun read(key: SessionKey, events: List<AgentEvent>): List<Attachment> =
        attachments(events, named = chat.flatMap { store.transcripts[it]?.events.orEmpty() } + calls(key, events))

    /**
     * The calls that handed back a picture: a bot chat is read without its tool calls
     * (`bot: true`), and a call's input is what names the file it read. None is no name.
     */
    private suspend fun calls(key: SessionKey, events: List<AgentEvent>): List<AgentEvent> {
        val ids = events.mapNotNull { e ->
            val p = e.payload as? Payload.ToolCompleted ?: return@mapNotNull null
            p.callId.takeIf { p.result.images.isNotEmpty() }
        }
        if (ids.isEmpty()) return emptyList()
        val reply = try {
            store.call(key.server, "get_session_calls", jsonOf("sessionId" to key.id, "callIds" to ids))
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            return emptyList()
        }
        return AgentEvent.list(reply["events"])
    }
}

/** The attachments of a bot's chat ([chat] newest session first), read again on each new event and on a reconnect. */
@Composable
fun rememberBotAttachments(server: String, chat: List<SessionKey>): BotAttachmentsModel {
    val store = LocalStore.current
    val model = remember(server, chat) { BotAttachmentsModel(store, server, chat) }
    val newest = chat.firstOrNull()?.let { store.transcripts[it]?.events?.lastOrNull()?.id }
    val up = store.serverState[server] == ConnState.Connected
    // A first read that failed is tried again; one that worked picks up what the bot sent since.
    LaunchedEffect(model, newest, up) { model.refresh() }
    return model
}

/**
 * The Attachments section: a thumbnail, the name, who sent it and when, newest first. All, You and
 * AI show only where both sides sent some. A picture opens the viewer paging through the list's
 * pictures; a recording opens over the sheet ([play]). Unlike the sheet's other sections it stays
 * when empty, saying so under its heading.
 */
@Composable
fun BotAttachments(model: BotAttachmentsModel, openImages: (List<Shot>, Int) -> Unit, play: (Attachment) -> Unit) {
    val scope = rememberCoroutineScope()
    val items = model.items
    val filtered = matching(items, model.filter)
    val shown = filtered.take(model.count)
    val more = model.more

    CompositionLocalProvider(LocalImageServer provides model.server) {
        Column {
            Row(Modifier.fillMaxWidth().padding(start = 12.dp, top = 8.dp).heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("Attachments", Modifier.weight(1f), style = Wain.Font.footnote.copy(color = Wain.secondary))
                if (mixed(items)) Row {
                    for ((label, value) in listOf("All" to null, "You" to true, "AI" to false)) {
                        val on = model.filter == value
                        Box(
                            Modifier.defaultMinSize(48.dp, 48.dp).clickable(role = Role.Tab) {
                                model.filter = value
                                // A filter can leave fewer than a page in hand: read on until it holds one.
                                scope.launch { model.fill() }
                            }.semantics { selected = on },
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                label,
                                Modifier.clip(CircleShape).background(if (on) Wain.raised else Wain.card)
                                    .heightIn(min = 32.dp).padding(horizontal = 12.dp, vertical = 7.dp),
                                style = Wain.Font.footnote.copy(color = if (on) Wain.text else Wain.secondary, fontWeight = if (on) FontWeight.Medium else null),
                            )
                        }
                    }
                }
            }
            // With older history unread, "none" would be a claim about the whole chat that Load more could disprove.
            if (shown.isEmpty() && !model.failed && !model.busy) Text(
                if (more) "None in recent messages." else "None yet.",
                Modifier.padding(start = 12.dp, end = 12.dp, top = 4.dp, bottom = 12.dp), style = Wain.Font.subhead.copy(color = Wain.secondary),
            )
            for (item in shown) AttachmentRow(item) {
                if (item.video != null) return@AttachmentRow play(item)
                val pictures = shown.filter { it.image != null }
                val shots = pictures.map { Shot(it.image!!, if (it.byYou) "Attached" else "Image", it.name) }
                openImages(shots, pictures.indexOfFirst { it.id == item.id }.coerceAtLeast(0))
            }
            if (more || model.failed || model.busy) Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp).clip(RoundedCornerShape(Wain.Radius.md))
                    .clickable(enabled = !model.busy) { scope.launch { model.loadMore() } }.padding(horizontal = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                // The thumbnails' column, so the mark lines up under them.
                Box(Modifier.width(36.dp), contentAlignment = Alignment.Center) {
                    Box(Modifier.size(28.dp).clip(RoundedCornerShape(Wain.Radius.sm)).background(Wain.raised), contentAlignment = Alignment.Center) {
                        when {
                            model.busy -> CircularProgressIndicator(Modifier.size(14.dp), color = Wain.secondary, trackColor = Wain.tile, strokeWidth = 2.dp)
                            model.failed -> Icon(Icons.Filled.Sync, null, Modifier.size(16.dp), tint = Wain.secondary)
                            else -> Icon(Icons.Filled.Add, null, Modifier.size(16.dp), tint = Wain.secondary)
                        }
                    }
                }
                Text(
                    when {
                        model.busy -> "Loading…"
                        model.failed -> "Couldn't load ${if (items.isEmpty()) "attachments" else "more"}. Try again"
                        else -> "Load more"
                    },
                    Modifier.weight(1f),
                    style = Wain.Font.body.copy(color = Wain.secondary),
                )
            }
        }
    }
}

@Composable
private fun AttachmentRow(item: Attachment, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).clip(RoundedCornerShape(Wain.Radius.md))
            .clickable(onClickLabel = "${if (item.video == null) "Open" else "Play"} ${item.name}", onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(Modifier.size(36.dp).clip(RoundedCornerShape(Wain.Radius.sm)).background(Wain.raised), contentAlignment = Alignment.Center) {
            if (item.image != null) RemoteImage(item.image, Modifier.fillMaxSize(), contentScale = ContentScale.Crop)
            else Icon(Icons.Filled.PlayArrow, null, Modifier.size(14.dp), tint = Wain.secondary)
        }
        Column(Modifier.weight(1f)) {
            Text(item.name, style = Wain.Font.body, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
            // The filters' own words, so a row says which one it falls under.
            Text(if (item.byYou) "You" else if (item.video != null) "AI · Recording" else "AI", style = Wain.Font.footnote.copy(color = Wain.tertiary))
        }
        parseDate(item.at)?.let { Text(shortAge(it), style = Wain.Font.footnote.copy(fontSize = 12.sp, lineHeight = 16.sp, color = Wain.tertiary)) }
    }
}

/** A recording, over the Tasks sheet in place of its list, as a Library video opens. `/file` serves recordings as they are. */
@Composable
fun AttachmentVideo(server: String, item: Attachment, back: () -> Unit) {
    val path = item.video ?: return
    Column {
        Row(Modifier.fillMaxWidth().padding(start = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back", tint = Wain.text) }
            Text(item.name, Modifier.weight(1f), style = Wain.Font.body, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Box(Modifier.padding(horizontal = 4.dp).padding(top = 8.dp)) {
            CompositionLocalProvider(LocalImageServer provides server) { RecordingPlayer(path) }
        }
    }
}
