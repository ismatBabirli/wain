package com.wainhq.wain.ui

import com.wainhq.wain.store.chatSetting
import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.OpenInNew
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.outlined.Cloud
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.outlined.PauseCircle
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material.icons.outlined.WifiOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.ModalBottomSheetProperties
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.layout.layout
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.wainhq.wain.model.BotItem
import com.wainhq.wain.model.BotRow
import com.wainhq.wain.model.BotVerdict
import com.wainhq.wain.model.Picks
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.model.Shot
import com.wainhq.wain.model.chatTime
import com.wainhq.wain.model.prStatus
import com.wainhq.wain.model.previewLine
import com.wainhq.wain.model.runningLabel
import com.wainhq.wain.model.verdictOf
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.store.Stall
import com.wainhq.wain.store.botChat
import com.wainhq.wain.store.isCloudBot
import com.wainhq.wain.store.offline
import com.wainhq.wain.store.botTasks
import com.wainhq.wain.store.ensureMarks
import com.wainhq.wain.store.hiddenAsks
import com.wainhq.wain.store.judgedStalls
import com.wainhq.wain.store.marksRead
import com.wainhq.wain.store.mergeTask
import com.wainhq.wain.store.stalls
import com.wainhq.wain.store.taskPr
import com.wainhq.wain.wire.Bot
import com.wainhq.wain.wire.ImageRef
import com.wainhq.wain.wire.MergeCard
import com.wainhq.wain.wire.PrMark
import com.wainhq.wain.wire.SessionItem
import com.wainhq.wain.wire.jsonOf
import com.wainhq.wain.wire.parseDate
import com.wainhq.wain.wire.shortAge
import com.wainhq.wain.wire.str
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

// BotViews.swift, restated: the list's bot row, the bot chat's rows, merge cards, Waiting on you and the Tasks sheet.

/** A bot row's unread count: the desktop's dark `oklch(0.55 0.2 25)`, deeper so white reads on it. */


// The list's row

/**
 * A bot in the list, the desktop sidebar's inbox row: its face, its name over how long since it
 * last spoke, and one line of its newest reply — typing dots while it works. The face carries the
 * state: yellow while it waits on the reader, the unread count once a reply lands.
 */
@OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)
@Composable
fun BotListRow(
    server: String,
    bot: Bot,
    chat: SessionKey?,
    /** Held while its menu is open, as the Move a bot board fills it. */
    pressed: Boolean = false,
    onLongClick: (() -> Unit)? = null,
    actions: List<androidx.compose.ui.semantics.CustomAccessibilityAction> = emptyList(),
    enabled: Boolean = true,
    motion: Boolean,
    onClick: () -> Unit,
) {
    val haptics = LocalHapticFeedback.current
    val store = LocalStore.current
    val item = chat?.let { store.items[it] }
    val attention = botAttention(server, bot, chat)
    val asking = attention.asking
    val isUnread = attention.unread
    val preview = chat?.let { store.botState.previews[it] }
    // Faded while its machine is out of reach: the row is the last thing it said. A Cloud machine
    // asleep is normal, and wakes on a send.
    val away = store.offline(server)
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 8.dp).clip(RoundedCornerShape(Wain.Radius.md))
            .background(if (pressed) Wain.raised else Color.Transparent)
            .combinedClickable(
                enabled = enabled,
                onClick = onClick,
                onLongClickLabel = onLongClick?.let { "Bot actions" },
                onLongClick = onLongClick?.let { open -> { haptics.performHapticFeedback(HapticFeedbackType.LongPress); open() } },
            )
            .semantics {
                if (actions.isNotEmpty()) customActions = actions
                if (attention.working) stateDescription = "Working"
            }
            .alpha(if (away) 0.5f else 1f).padding(start = 8.dp, end = 8.dp, top = 10.dp, bottom = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        BotAttentionFace(bot, attention, showsWork = enabled, motion = motion)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                BellTitle(
                    bot.name, store.chatSetting(server, chat?.id, bot.id), Wain.Font.body.copy(fontWeight = if (isUnread) FontWeight.SemiBold else FontWeight.Normal),
                    Modifier.weight(1f),
                ) {
                    // A bot on its own Cloud machine (#258).
                    if (store.isCloudBot(server)) Icon(Icons.Outlined.Cloud, "On Cloud", Modifier.padding(start = 6.dp).size(14.dp), tint = Wain.tertiary)
                }
                if (away) Icon(Icons.Outlined.WifiOff, "Server offline", Modifier.size(14.dp), tint = Wain.tertiary)
                else parseDate(item?.modified)?.let { Text(shortAge(it), style = Wain.Font.footnote.copy(color = Wain.tertiary)) }
            }
            // No line at all with nothing to say, so the name sits level with the face.
            // A server that words the line sends it plain; an older one sends the raw reply.
            val line = preview?.takeIf { it.plain }?.text
                ?: previewLine(preview?.text ?: bot.greeting?.lastOrNull() ?: bot.welcome ?: "")
            if (item?.busy == true && !asking) {
                Box(Modifier.heightIn(min = 20.dp), contentAlignment = Alignment.CenterStart) { TypingDots() }
            } else if (asking) {
                Text(if (line.isEmpty()) "Waiting on you" else "Waiting on you: $line", style = Wain.Font.footnote.copy(fontSize = 14.sp, lineHeight = 20.sp, color = Wain.mark),
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
            } else if (line.isNotEmpty()) {
                Text(line, style = Wain.Font.footnote.copy(fontSize = 14.sp, lineHeight = 20.sp, color = if (isUnread) Wain.text else Wain.secondary),
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

internal data class BotAttention(val asking: Boolean, val unread: Boolean, val replies: Int, val working: Boolean) {
    val stripPriority: Int get() = if (asking) 0 else if (working) 1 else 2
    val unreadCount: Int get() = if (asking || !unread) 0 else maxOf(1, replies)
    val statusText: String get() {
        val badge = when {
            asking -> "Waiting on you"
            unread -> unreadReplyText(replies)
            else -> null
        }
        return listOfNotNull(badge, "Working".takeIf { working }).joinToString(", ")
    }
}

/** A request from a bot's task is shown in its chat too. */
@Composable
internal fun botAttention(server: String, bot: Bot, chat: SessionKey?, forStrip: Boolean = false): BotAttention {
    val store = LocalStore.current
    val chats = store.botChat(server, bot)
    val tasks = store.botTasks(chats)
    val sessions = chats + tasks
    return BotAttention(
        asking = if (forStrip) sessions.any { store.isAsking(it) }
        else chat?.let { store.isAsking(it) } == true || store.hiddenAsks(tasks).isNotEmpty(),
        unread = chat?.let { store.items[it]?.status } == "completed",
        replies = chat?.let { store.botState.previews[it]?.replies } ?: 0,
        working = sessions.any { store.items[it]?.busy == true && !store.isAsking(it) },
    )
}

/** The existing count and face, shared by the row and the collapse preview. */
@Composable
internal fun BotAttentionFace(bot: Bot, attention: BotAttention, showsWork: Boolean = false, motion: Boolean = true) {
    Box {
        if (showsWork) Box(Modifier.matchParentSize(), contentAlignment = Alignment.Center) {
            BotWorkingOrb(attention.working, motion)
        }
        BotFace(bot, 44.dp)
        Box(Modifier.align(Alignment.BottomEnd)) { Badge(attention.asking, attention.unread, attention.replies) }
    }
}

private fun unreadReplyText(replies: Int) = if (replies == 1) "1 new reply" else "$replies new replies"

/** Ringed in the page's colour, the desktop's cut-out hole. */
@Composable
private fun Badge(asking: Boolean, isUnread: Boolean, replies: Int) {
    if (asking) {
        Box(
            Modifier.offset(x = 1.dp).size(12.dp).clip(CircleShape).background(Wain.page).padding(2.dp).clip(CircleShape).background(Wain.mark)
                .semantics { contentDescription = "Waiting on you" },
        )
    } else if (isUnread) {
        Box(
            Modifier.offset(x = 2.dp, y = 1.dp).clip(CircleShape).background(Wain.page).padding(2.dp)
                .heightIn(min = 18.dp).widthIn(min = 18.dp).clip(CircleShape).background(Wain.unread)
                .semantics { contentDescription = unreadReplyText(replies) },
            contentAlignment = Alignment.Center,
        ) {
            if (replies > 0) Text("$replies", Modifier.padding(horizontal = 5.dp), style = Wain.Font.footnoteStrong.copy(fontSize = 11.sp, lineHeight = 14.sp))
        }
    }
}

/** A bot's header: a bot's folder is no project, so its face and name as a chip, which opens the bot. */
@Composable
fun BotTitle(bot: Bot, modifier: Modifier = Modifier, edit: () -> Unit) {
    Row(
        modifier.widthIn(max = 240.dp).height(44.dp).clip(CircleShape).background(Wain.card).border(1.dp, Wain.hairline, CircleShape)
            .clickable(onClickLabel = "Edit bot", onClick = edit).padding(start = 6.dp, end = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        BotFace(bot, 32.dp)
        Text(bot.name, style = Wain.Font.headline, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

// The chat

/** Before the first row, and before any row 15 minutes or more after the one above. */
fun timeLabel(rows: List<BotRow>, i: Int): String? {
    val at = parseDate(rows[i].ts) ?: return null
    if (i > 0) {
        val before = parseDate(rows[i - 1].ts)
        if (before != null && at - before < 15 * 60_000L) return null
    }
    return chatTime(at)
}

/** A card the reader has written three times past shrinks to its one line. */
/** Cards a newer visible card for the same PR stands over: one visible merge card per PR (#451). */
fun hiddenCardIds(items: List<BotItem>, store: com.wainhq.wain.store.Store, server: String): Set<String> {
    fun taskKey(card: MergeCard): SessionKey? =
        if (card.machine == null) SessionKey(server, card.taskId)
        else store.servers.firstOrNull { it.via?.parent == server && (it.via.machine == card.machine || it.name == card.machine) }?.let { SessionKey(it.id, card.taskId) }
    val latest = mutableMapOf<String, String>()
    for (item in items) {
        if (item !is BotItem.Card) continue
        val gone = taskKey(item.card)?.let { store.items[it]?.dismissedPrs }?.any { it.url == item.card.url } ?: false
        if (!gone) latest[item.card.url] = item.id
    }
    return items.filterIsInstance<BotItem.Card>().filter { latest[it.card.url] != it.id }.map { it.id }.toSet()
}

fun lateCard(items: List<BotItem>, row: BotRow): Boolean {
    val card = (row as? BotRow.One)?.item as? BotItem.Card ?: return false
    val i = items.indexOfFirst { it.id == card.id }
    if (i < 0) return false
    return items.subList(i + 1, items.size).count { it is BotItem.User } >= 3
}

/** Above a bot's reply to a routine run's report: the routine and when it reported. Opens the Routines tab. */
@Composable
private fun RoutineLabel(tag: com.wainhq.wain.model.RoutineTag, open: () -> Unit) {
    val context = LocalContext.current
    val at = parseDate(tag.ts)?.let { android.text.format.DateFormat.getTimeFormat(context).format(java.util.Date(it)) }
    Row(
        Modifier.clip(RoundedCornerShape(Wain.Radius.sm)).clickable(onClick = open).padding(start = 4.dp, end = 6.dp, top = 2.dp, bottom = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Glyph24(14.dp) { routinesGlyph(Wain.tertiary, false) }
        Text(listOfNotNull(tag.name, at).joinToString(" · "), style = Wain.Font.footnote.copy(fontSize = 12.sp, lineHeight = 16.sp, color = Wain.tertiary), maxLines = 1)
    }
}

/** A routine's run (#258): its name over the prompt it was given, in the reader's blue, since the reader wrote it. */
@Composable
private fun RoutinePrompt(name: String, prompt: String) {
    Column(Modifier.fillMaxWidth().padding(start = 56.dp), horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text("$name · routine", Modifier.padding(end = 6.dp), style = Wain.Font.footnote.copy(fontSize = 12.sp, lineHeight = 16.sp, color = Wain.tertiary))
        ClampedText(
            prompt, Wain.Font.body.copy(color = Wain.onSent),
            Modifier.clip(RoundedCornerShape(20.dp, 20.dp, 6.dp, 20.dp)).background(Wain.sent).padding(horizontal = 14.dp, vertical = 10.dp),
        )
    }
}

/**
 * A notice in a bot's chat; on a bot on Cloud, one of its machine's lines (#258), marked by kind:
 * the deletion warning an amber card, the rest a muted line behind their icon. Others draw plain.
 */
@Composable
fun CloudBotLineRow(text: String, kind: String?) {
    val words = Wain.Font.subhead.copy(fontSize = 14.sp, lineHeight = 20.sp)
    if (kind == "deletes") {
        Row(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(Wain.mark.copy(alpha = 0.18f)).padding(12.dp),
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(Icons.Outlined.WarningAmber, null, Modifier.padding(top = 1.dp).size(18.dp), tint = Wain.mark)
            Text(text, Modifier.weight(1f), style = words)
        }
        return
    }
    val icon = when (kind) {
        "skipped" -> Icons.Outlined.PauseCircle
        "waiting" -> Icons.Outlined.Schedule
        "deleted" -> Icons.Outlined.Delete
        "info" -> Icons.Outlined.Info
        else -> null
    }
    Row(Modifier.fillMaxWidth().padding(start = 6.dp, end = 4.dp, top = 2.dp, bottom = 2.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        icon?.let { Icon(it, null, Modifier.padding(top = 2.dp).size(16.dp), tint = Wain.tertiary) }
        Text(text, Modifier.weight(1f), style = words.copy(color = Wain.secondary))
    }
}

/** One row of a bot's chat with what goes above it: the NEW divider and a time label. */
@Composable
fun BotChatRow(
    key: SessionKey, rows: List<BotRow>, i: Int, items: List<BotItem>, newFrom: String?, openTask: (SessionKey) -> Unit,
    openSession: (SessionKey) -> Unit, openRoutines: () -> Unit = {}, hiddenCards: Set<String> = emptySet(),
) {
    val row = rows[i]
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(28.dp)) {
        if (row.id == newFrom) NewDivider()
        timeLabel(rows, i)?.let {
            Text(it, Modifier.fillMaxWidth().padding(top = 8.dp), style = Wain.Font.footnote.copy(color = Wain.tertiary), textAlign = TextAlign.Center)
        }
        BotRowView(key, row, lateCard(items, row), row.id in hiddenCards, openTask, openSession, openRoutines)
    }
}

/**
 * An agent's reply as a bot chat draws it: a card-filled bubble short of the trailing edge, the
 * reader's reaction on its bottom corner, beside what was read. `modifier` is the bubble's own.
 *
 * A reaction lands on a message already read, so it must move nothing: the badge sits out to the
 * side, in the room the bubble stops short of, and inside the bubble's own height, which one line
 * of text gives it. Hung under the bubble it needed padding to clear the next row, and the chat
 * jumped. It laps the bubble by its padding less the ring, so no text is under it.
 */
@Composable
fun ReplyBubble(text: String, reaction: String? = null, modifier: Modifier = Modifier) {
    Box(Modifier.padding(end = 32.dp)) {
        Box(modifier.clip(RoundedCornerShape(Wain.Radius.xl)).background(Wain.card).padding(horizontal = 12.dp, vertical = 10.dp)) {
            MarkdownText(text, agent = true)
        }
        reaction?.let { Box(Modifier.align(Alignment.BottomEnd).hung(x = (-8).dp, y = (-40).dp)) { ReactionBadge(it, mine = true) } }
    }
}

/** Draws its content `x`, `y` from where it is put and takes no room there, so a badge landing resizes nothing. */
private fun Modifier.hung(x: Dp, y: Dp = 0.dp) = layout { measurable, _ ->
    val placeable = measurable.measure(Constraints())
    layout(0, 0) { placeable.placeRelative(x.roundToPx(), y.roundToPx()) }
}

/** Where the replies the reader has not seen begin, as a messenger marks it. */
@Composable
fun NewDivider() {
    Row(Modifier.fillMaxWidth().semantics { contentDescription = "New messages" }, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Box(Modifier.weight(1f).height(1.dp).background(Wain.border))
        Text("New messages", style = Wain.Font.footnote.copy(fontSize = 11.sp, letterSpacing = 0.3.sp, color = Wain.secondary))
        Box(Modifier.weight(1f).height(1.dp).background(Wain.border))
    }
}

/**
 * The reader's own words in a bot's chat: the sent bubble, the bot's reaction out to the side of
 * its top corner, where it lands without moving anything — see [ReplyBubble].
 */
@Composable
fun BotUserBubble(text: String, images: List<ImageRef> = emptyList(), reaction: String? = null) {
    Column(Modifier.fillMaxWidth().padding(start = 48.dp), horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(4.dp)) {
        // A message of pictures alone has no bubble, so the badge sits on the first one's corner.
        if (images.isNotEmpty()) BoxWithConstraints {
            Thumbnails(images, end = true, sent = true)
            val wide = minOf(maxWidth, 72.dp * images.size + 4.dp * (images.size - 1))
            if (text.isEmpty()) reaction?.let { Box(Modifier.align(Alignment.TopEnd).hung(x = -wide - 32.dp)) { ReactionBadge(it) } }
        }
        if (text.isNotEmpty()) {
            Box {
                ClampedText(
                    text,
                    Wain.Font.body.copy(color = Wain.onSent),
                    Modifier.clip(RoundedCornerShape(Wain.Radius.xl)).background(Wain.sent).padding(horizontal = 14.dp, vertical = 10.dp),
                )
                reaction?.let { Box(Modifier.align(Alignment.TopStart).hung(x = (-32).dp)) { ReactionBadge(it) } }
            }
        } else if (images.isEmpty()) reaction?.let { ReactionBadge(it) }
    }
}

/**
 * An agent-sent message or task report folded to one line: who sent it, then the start of its
 * text. Tapping anywhere opens its card; TalkBack reads "Message from X, collapsed. Double-tap
 * to expand.", and a report's "Show less" reads "Collapse report".
 */
@Composable
private fun FoldedMessage(
    face: @Composable (Unit) -> Unit,
    name: String,
    label: String? = null,
    preview: String,
    ariaLabel: String,
    showLess: Boolean = false,
    content: @Composable () -> Unit,
) {
    // Saveable so an opened pill stays open when its lazy row leaves composition and returns.
    var open by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf(false) }
    Column(Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End) {
        if (!open) {
            Row(
                Modifier
                    .wrapContentWidth()
                    .clip(CircleShape)
                    .background(Wain.card)
                    .border(1.dp, Wain.border, CircleShape)
                    .clickable(role = androidx.compose.ui.semantics.Role.Button) { open = true }
                    .semantics {
                        contentDescription = "$ariaLabel, collapsed"
                        stateDescription = "collapsed"
                    }
                    .padding(horizontal = 12.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                face(Unit)
                Text(name, style = Wain.Font.subhead.copy(color = Wain.text), maxLines = 1)
                Text(preview, style = Wain.Font.footnote.copy(color = Wain.secondary), maxLines = 1, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis, modifier = Modifier.weight(1f, fill = false))
                Chevron(false)
            }
        } else {
            Column(
                Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(Wain.Radius.lg))
                    .background(Wain.card)
                    .border(1.dp, Wain.border, RoundedCornerShape(Wain.Radius.lg))
                    .padding(14.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(
                    Modifier
                        .fillMaxWidth()
                        .clickable(role = androidx.compose.ui.semantics.Role.Button) { open = false }
                        .semantics {
                            contentDescription = "$ariaLabel, expanded"
                            stateDescription = "expanded"
                        },
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    face(Unit)
                    Text(name, style = Wain.Font.subhead.copy(color = Wain.text), maxLines = 1)
                    if (label != null) Text(label, style = Wain.Font.footnote.copy(color = Wain.secondary))
                    Spacer(Modifier.weight(1f))
                    Chevron(true)
                }
                content()
                if (showLess) {
                    Text(
                        "Show less",
                        style = Wain.Font.footnote.copy(color = Wain.secondary),
                        modifier = Modifier
                            .clip(RoundedCornerShape(6.dp))
                            .clickable(role = androidx.compose.ui.semantics.Role.Button) { open = false }
                            .semantics { contentDescription = "Collapse report" }
                            .padding(vertical = 4.dp),
                    )
                }
            }
        }
    }
}

@Composable
private fun BotRowView(key: SessionKey, row: BotRow, late: Boolean, hiddenCard: Boolean, openTask: (SessionKey) -> Unit, openSession: (SessionKey) -> Unit, openRoutines: () -> Unit) {
    val store = LocalStore.current
    var expanded by remember { mutableStateOf(false) }

    /**
     * The task by its index entry, or by a prefix of its id as `wain session send` takes one: on the
     * bot's server first, then on any server, since a task on another machine (`--machine`) is that
     * machine's, reached as a shared server or a paired one.
     */
    fun task(id: String): SessionKey? {
        val exact = SessionKey(key.server, id)
        if (store.items[exact] != null) return exact
        val prefix = id.lowercase()
        val hits = store.items.keys.filter { it.id.startsWith(prefix) }
        return hits.filter { it.server == key.server }.singleOrNull() ?: hits.singleOrNull()
    }

    @Composable
    fun line(verb: String, chip: @Composable () -> Unit) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(verb, style = Wain.Font.subhead.copy(color = Wain.tertiary))
            chip()
        }
    }

    /** `fallback` names a task gone from the index, as a settled one is. */
    @Composable
    fun taskChip(id: String, fallback: String? = null) {
        val found = task(id)
        val title = found?.let { store.items[it]?.title }?.ifEmpty { null } ?: fallback ?: "Task"
        Chip(found?.id ?: id, null, title, found?.let { { openTask(it) } })
    }

    @Composable
    fun botChip(id: String?, name: String) {
        val bots = store.bots[key.server].orEmpty()
        val named = bots.filter { it.name.equals(name, ignoreCase = true) }
        val bot = bots.firstOrNull { it.id == id } ?: bots.firstOrNull { it.id == name } ?: named.singleOrNull()
        val chat = bot?.let { store.botChat(key.server, it).lastOrNull() }
        Chip(bot?.id ?: id ?: name, bot, bot?.name ?: name, chat?.let { { openSession(it) } })
    }

    when (row) {
        is BotRow.Talk -> {
            val seen = mutableSetOf<String>()
            val parties = row.targets.filter { seen.add(task(it)?.id ?: it) }
            if (parties.size == 1) line("Messaged") { taskChip(parties[0]) }
            else Column(Modifier.animateContentSize(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                line("Messaged") {
                    Row(Modifier.clickable { expanded = !expanded }, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Row(horizontalArrangement = Arrangement.spacedBy((-8).dp)) {
                            for (p in parties.take(3)) BotFace(task(p)?.id ?: p, size = 20.dp)
                        }
                        Text("${parties.size} tasks", style = Wain.Font.subhead)
                        Chevron(expanded)
                    }
                }
                if (expanded) Column(
                    // The rail the opened list hangs on, as iOS draws it.
                    Modifier.drawBehind { drawLine(Wain.border, Offset.Zero, Offset(0f, size.height), 1.dp.toPx()) }.padding(start = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) { for (p in parties) taskChip(p) }
            }
        }
        is BotRow.One -> when (val item = row.item) {
            is BotItem.User -> BotUserBubble(item.text, item.images, item.reaction)
            is BotItem.Assistant -> Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                item.routine?.let { RoutineLabel(it, openRoutines) }
                Reactable(SessionKey(key.server, item.sessionId ?: key.id), item.id, item.reaction) {
                    ReplyBubble(item.text, item.reaction, it)
                }
            }
            is BotItem.Notice -> FailureRow(item.text)
            is BotItem.Card -> if (!hiddenCard) Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                MergeCardView(key.server, item.card, late, openTask)
                val pr = store.marks[com.wainhq.wain.model.ProjectKey(key.server, item.card.prPath)]?.values?.firstOrNull { it.number == item.card.number }
                val owner = store.bot(key)
                if (pr?.state == "OPEN" && owner != null) AutoMergeStrip(key.server, owner)
            }
            is BotItem.Issues -> IssueCardView(key.server, item, settled = store.items[key]?.archived == true)
            is BotItem.Task -> line("Started a new task") { taskChip(item.sessionId, item.title) }
            is BotItem.BotMessage -> FoldedMessage(
                face = { sender ->
                    val bot = store.bots[key.server]?.firstOrNull { it.id == item.botId }
                    if (bot != null) BotFace(bot, 20.dp) else BotFace(item.botId, size = 20.dp)
                },
                name = item.title.ifEmpty { "Another bot" },
                preview = item.text.lineSequence().firstOrNull()?.trim().orEmpty(),
                ariaLabel = "Message from ${item.title.ifEmpty { "Another bot" }}",
            ) {
                Text(item.text, style = Wain.Font.body.copy(color = Wain.text))
            }
            is BotItem.Report -> FoldedMessage(
                face = { BotFace(item.sessionId, size = 20.dp) },
                name = item.title.ifEmpty { "Task" },
                label = "Report",
                preview = item.text.lineSequence().firstOrNull()?.trim().orEmpty(),
                ariaLabel = "Report from ${item.title.ifEmpty { "Task" }}",
                showLess = true,
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    MarkdownText(item.text, agent = true)
                    if (item.images.isNotEmpty()) Thumbnails(item.images, end = true, sent = true)
                }
            }
            is BotItem.BotSent -> line("Messaged") { botChip(item.botId, item.name) }
            is BotItem.Learned -> LearnedRow(SessionKey(key.server, item.sessionId), item)
            is BotItem.Secret -> SecretAnswerLine(item.answer, key.server)
            is BotItem.Login -> LoginAnswerLine(item.answer, key.server)
            is BotItem.Restart -> RestartLine(item.cut)
            is BotItem.Notify -> NotifySetLine(key.server, item.set)
            is BotItem.CloudLost -> CloudLostLine(item.lost)
            is BotItem.Routine -> RoutinePrompt(item.name, item.prompt)
            is BotItem.Line -> CloudBotLineRow(item.text, item.kind)
            is BotItem.SignedIn -> SignedInLine(item.harness)
            is BotItem.Sent -> {}
        }
    }
}

/** A face and a name, inline in a line of the chat; a tap opens it where there is something to open. */
@Composable
internal fun Chip(seed: String, bot: Bot?, title: String, open: (() -> Unit)?, size: androidx.compose.ui.unit.Dp = 18.dp) {
    Row(
        Modifier.clip(RoundedCornerShape(6.dp)).clickable(enabled = open != null) { open?.invoke() },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        if (bot != null) BotFace(bot, size) else BotFace(seed, size = size)
        Text(title, style = Wain.Font.subhead, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

// Merge card

/**
 * The chat's merge card: the task and its PR's state, with Merge once GitHub says it can land, or
 * Fix conflicts. One line once merged or long past.
 */
@Composable
fun MergeCardView(server: String, card: MergeCard, compact: Boolean, openTask: (SessionKey) -> Unit) {
    val store = LocalStore.current
    val uri = LocalUriHandler.current
    val pr = store.marks[com.wainhq.wain.model.ProjectKey(server, card.prPath)]?.values?.firstOrNull { it.number == card.number }
    val read = store.marksRead(server, card.prPath)
    // The task where the phone can reach it: the chat's server, or a shared machine's. Null where it is not shared.
    val task = if (card.machine == null) SessionKey(server, card.taskId)
    else store.servers.firstOrNull { it.via?.parent == server && (it.via.machine == card.machine || it.name == card.machine) }?.let { SessionKey(it.id, card.taskId) }
    val title = task?.let { store.items[it]?.title }?.ifEmpty { null } ?: card.title
    val verdict = pr?.let { verdictOf(it) }
    // Said, never enforced: merging over it is the reader's call.
    val work = if (pr?.state == "MERGED") null else task?.let { store.tasks[it] }?.let { runningLabel(it) }
    // Keyed on the task's server connecting: a card mounted before that
    // server was reachable skips it in `loadSettled`, and must ask again
    // once it lands, or a settled task's dismissal never fills in (#451).
    val taskConnected = store.serverState[task?.server ?: server] == ConnState.Connected
    val taskLoaded = task?.let { store.items[it] } != null
    LaunchedEffect(card.prPath, taskConnected, taskLoaded) {
        store.ensureMarks(server, card.prPath)
        if (task?.let { store.items[it] } == null) store.loadSettled(task?.server ?: server)
    }
    // Put away by its task since it was posted: the card leaves with the mark (#451).
    if (task?.let { store.items[it]?.dismissedPrs }?.any { it.url == card.url } == true) return

    if (compact || pr?.state == "MERGED" || (read && pr == null)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            pr?.let { PrGlyph(it, 14.dp) }
            Text(
                if (pr?.state == "MERGED") "Merged #${card.number}" else "#${card.number}",
                Modifier.clickable { runCatching { uri.openUri(card.url) } }, style = Wain.Font.subhead.copy(color = Wain.secondary),
            )
            Text("·", style = Wain.Font.subhead.copy(color = Wain.tertiary))
            Box(Modifier.weight(1f, fill = false)) { Chip(card.taskId, null, title, task?.let { { openTask(it) } }, 16.dp) }
            work?.let {
                Orb(OrbKind.Background, 14.dp)
                Text(it, style = Wain.Font.subhead.copy(color = Wain.secondary), maxLines = 1)
            }
            Spacer(Modifier.weight(1f))
            if (pr != null && verdict != null) MergeControl(server, card, pr, verdict, task)
        }
    } else {
        Row(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.group)).background(Wain.card)
                .border(1.dp, Wain.hairline, RoundedCornerShape(Wain.Radius.group)).padding(14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            BotFace(card.taskId, size = 28.dp)
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    title, Modifier.clickable(enabled = task != null) { task?.let(openTask) },
                    style = Wain.Font.body, maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                    pr?.let { PrGlyph(it, 14.dp) }
                    Text("#${card.number}", Modifier.clickable { runCatching { uri.openUri(card.url) } }, style = Wain.Font.footnote.copy(color = Wain.secondary))
                    if (pr?.state == "OPEN" && pr.checksState == "RUNNING") ChecksSpinner(13.dp)
                    words(pr, verdict)?.let { (text, tone) -> Text(text, style = Wain.Font.footnote.copy(color = tone), maxLines = 1) }
                    work?.let {
                        Text("·", style = Wain.Font.footnote.copy(color = Wain.tertiary))
                        Orb(OrbKind.Background, 14.dp)
                        Text(it, style = Wain.Font.footnote.copy(color = Wain.secondary), maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
            if (pr != null && verdict != null) MergeControl(server, card, pr, verdict, task)
        }
    }
}

private fun words(pr: PrMark?, verdict: BotVerdict?): Pair<String, Color>? {
    if (pr == null || verdict == null) return "Reading status…" to Wain.tertiary
    return when (verdict) {
        BotVerdict.Merged -> "Merged" to Wain.tertiary
        BotVerdict.Closed -> "Closed without merging" to Wain.tertiary
        BotVerdict.Unknown -> "Checking mergeability…" to Wain.mark
        BotVerdict.Behind -> "Behind base" to Wain.mark
        BotVerdict.Blocked -> "Blocked" to Wain.mark
        else -> null
    }
}

@Composable
private fun MergeControl(server: String, card: MergeCard, pr: PrMark, verdict: BotVerdict, task: SessionKey?) {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    var asked by remember { mutableStateOf(false) }
    if (pr.state == "OPEN" && !pr.isDraft && verdict == BotVerdict.Ready) {
        MergeTaskButton(server, card.taskId, card.prPath, card.number, card.branch)
    } else if (pr.state == "OPEN" && verdict == BotVerdict.Conflict && task != null) {
        Text(
            if (asked) "Asked the task" else "Fix conflicts",
            Modifier.height(34.dp).clip(CircleShape).background(Wain.raised).clickable(enabled = !asked) {
                asked = true
                scope.launch {
                    if (!store.send(task, "PR #${card.number} has merge conflicts with its base branch. Fix them and push.")) asked = false
                }
            }.padding(horizontal = 14.dp, vertical = 7.dp),
            style = Wain.Font.pill,
        )
    }
}

private enum class MergeMethod(val label: String) { squash("Squash and merge"), merge("Create a merge commit"), rebase("Rebase and merge") }

private fun Context.botPrefs() = getSharedPreferences("bots", Context.MODE_PRIVATE)

/** Merge for a bot's task: the method kept, a confirm, then the task settled. */
@Composable
fun MergeTaskButton(server: String, taskId: String, cwd: String, number: Int, branch: String, modifier: Modifier = Modifier) {
    val store = LocalStore.current
    val context = LocalContext.current
    val haptics = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    var confirming by remember { mutableStateOf(false) }
    var merging by remember { mutableStateOf(false) }
    val kept = remember { MergeMethod.entries.firstOrNull { it.name == context.botPrefs().getString("mergeMethod", null) } ?: MergeMethod.squash }
    Text(
        if (merging) "Merging…" else "Merge",
        modifier.height(34.dp).clip(CircleShape).background(Wain.merge).clickable(enabled = !merging) { confirming = true }
            .padding(horizontal = 16.dp, vertical = 7.dp),
        style = Wain.Font.pill.copy(color = Color.White),
    )
    if (confirming) AlertDialog(
        onDismissRequest = { confirming = false },
        containerColor = Wain.card,
        title = { Text("${kept.label} #$number?", style = Wain.Font.headline) },
        text = {
            Column {
                Text("The task settles once it lands.", style = Wain.Font.subhead.copy(color = Wain.secondary))
                Spacer(Modifier.height(12.dp))
                // The kept method first, so a second merge is one tap.
                for (m in listOf(kept) + MergeMethod.entries.filter { it != kept }) Text(
                    m.label,
                    Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.md)).clickable {
                        confirming = false
                        merging = true
                        context.botPrefs().edit().putString("mergeMethod", m.name).apply()
                        scope.launch {
                            val ok = store.mergeTask(server, taskId, cwd, number, branch, m.name)
                            haptics.performHapticFeedback(if (ok) HapticFeedbackType.LongPress else HapticFeedbackType.TextHandleMove)
                            merging = false
                        }
                    }.padding(vertical = 12.dp, horizontal = 4.dp),
                    style = Wain.Font.body.copy(color = if (m == MergeMethod.squash) Wain.text else Wain.text),
                )
            }
        },
        confirmButton = {},
        dismissButton = { TextButton({ confirming = false }) { Text("Cancel", color = Wain.secondary) } },
    )
}

// Waiting on you

/** Rows drawn before "Show N more", which opens them all in a sheet, so a long card doesn't push the chat off screen. */
private const val STALL_ROWS_SHOWN = 2

/**
 * The card at the foot of a bot's chat: its tasks that wait on the reader. A tap opens in a sheet
 * what the bot said about the task (`bot_task_reply`); with none, the tap opens the task. X puts
 * the card away until one of them moves and stalls again.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun StalledCard(chat: SessionKey, botId: String, tasks: List<SessionKey>, openTask: (SessionKey) -> Unit) {
    val store = LocalStore.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var dismissed by remember { mutableStateOf(context.botPrefs().getString("dismissedStalls", "").orEmpty()) }
    var picked by remember { mutableStateOf<Pair<Stall, String>?>(null) }
    var reading by remember { mutableStateOf<String?>(null) }
    var all by remember { mutableStateOf(false) }
    // Stalls ripen with time alone, so the card looks again each minute.
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) { while (true) { delay(60_000); now = System.currentTimeMillis() } }
    // Tasks are hidden, so the list never reads their repos' marks, and a ready PR would sit here with no Merge.
    LaunchedEffect(tasks) {
        tasks.mapNotNull { k -> store.items[k]?.let { k.server to it.projectPath } }.toSet().forEach { (s, p) -> store.ensureMarks(s, p) }
    }

    fun visible(): List<Stall> {
        val gone = dismissed.split("\n").toSet()
        val card = store.judgedStalls(chat.server, botId, tasks, now) ?: store.stalls(tasks, now)
        return card.filter { it.id !in gone }
    }

    /** Reads the bot's reply before deciding: a sheet for it, or the task where there is none or the read failed. */
    fun pick(s: Stall) {
        if (reading != null) return
        reading = s.id
        scope.launch {
            val text = runCatching {
                store.call(chat.server, "bot_task_reply", jsonOf("sessionId" to chat.id, "taskId" to s.task.id), timeoutMs = 8_000).str
            }.getOrNull()
            reading = null
            if (text != null) picked = s to text
            else if (!s.offline) { all = false; openTask(s.task) }
        }
    }

    val rows = visible()
    if (rows.isNotEmpty()) {
        Column(
            Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.lg)).border(1.dp, Wain.border, RoundedCornerShape(Wain.Radius.lg)).padding(4.dp),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Row(Modifier.padding(start = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("Waiting on you", Modifier.weight(1f), style = Wain.Font.footnote.copy(color = Wain.secondary))
                Box(
                    Modifier.size(28.dp).clip(CircleShape).clickable {
                        // Capped, so years of dismissals never grow without end.
                        dismissed = (dismissed.split("\n").filter { it.isNotEmpty() } + rows.map { it.id }).takeLast(200).joinToString("\n")
                        context.botPrefs().edit().putString("dismissedStalls", dismissed).apply()
                    }.semantics { contentDescription = "Dismiss" },
                    contentAlignment = Alignment.Center,
                ) { Icon(Icons.Filled.Close, null, Modifier.size(14.dp), tint = Wain.tertiary) }
            }
            for (s in rows.take(STALL_ROWS_SHOWN)) StallRowView(chat, s, reading == s.id) { pick(s) }
            if (rows.size > STALL_ROWS_SHOWN) Text(
                "Show ${rows.size - STALL_ROWS_SHOWN} more",
                Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.md)).clickable { all = true }.padding(vertical = 8.dp),
                style = Wain.Font.footnote.copy(color = Wain.secondary), textAlign = TextAlign.Center,
            )
        }
    }

    if (all) ModalBottomSheet({ all = false }, containerColor = Wain.page) {
        Column(Modifier.padding(horizontal = 8.dp).padding(bottom = 24.dp).verticalScroll(rememberScrollState())) {
            CountTitle("Waiting on you", rows.size, Modifier.padding(start = 12.dp, bottom = 8.dp))
            for (s in rows) StallRowView(chat, s, reading == s.id) { pick(s) }
        }
    }
    picked?.let { (s, text) ->
        BotReplySheet(chat, s.task, s.item.title, text, s.item, close = { picked = null }) {
            picked = null
            all = false
            if (!s.offline) openTask(s.task)
        }
    }
}

@Composable
private fun StallRowView(chat: SessionKey, s: Stall, reading: Boolean, onClick: () -> Unit) {
    val need = s.judged?.need ?: s.item.need?.let { n ->
        val at = parseDate(n.at)
        val moved = parseDate(s.item.modified)
        if (at != null && moved != null && at >= moved) n.text else null
    }
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.md)).clickable(onClick = onClick).padding(horizontal = 8.dp, vertical = 6.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        BotFace(s.task.id, size = 32.dp)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(s.item.title.ifEmpty { "Untitled" }, Modifier.weight(1f, fill = false), style = Wain.Font.subhead, maxLines = 1, overflow = TextOverflow.Ellipsis)
                s.pr?.let {
                    PrGlyph(it, 13.dp)
                    Text("#${it.number}", style = Wain.Font.footnote.copy(color = if (s.ready) Wain.add else Wain.secondary))
                }
                Spacer(Modifier.weight(1f))
                if (s.ready && s.pr != null) {
                    val repo = s.judged?.repo
                    when {
                        s.checking -> Text("Checking…", style = Wain.Font.footnote.copy(color = Wain.tertiary))
                        // Its machine is down or out of reach: the bot's server merges by repo.
                        s.offline && repo != null -> MergeTaskButton(chat.server, s.task.id, "github:$repo", s.pr.number, s.pr.headRefName)
                        !s.offline -> MergeTaskButton(s.task.server, s.task.id, s.item.projectPath, s.pr.number, s.pr.headRefName)
                    }
                }
                when {
                    reading -> CircularProgressIndicator(Modifier.size(12.dp), color = Wain.tertiary, strokeWidth = 1.5.dp)
                    s.offline -> Icon(Icons.Outlined.WifiOff, "Offline · last known state", Modifier.size(13.dp), tint = Wain.tertiary)
                    else -> parseDate(s.item.modified)?.let { Text(shortAge(it), style = Wain.Font.footnote.copy(color = Wain.tertiary)) }
                }
            }
            if (need != null) Text(need, style = Wain.Font.subhead.copy(color = Wain.text.copy(alpha = 0.7f)))
            // A need may never come (bot asleep, nothing to add), so no skeleton waits on one.
            else if (!s.ready) Text("Waiting for your reply", style = Wain.Font.subhead.copy(color = Wain.secondary))
        }
    }
}

/** A sheet's title with its count beside it, quieter, as the desktop's tab headers draw it. */
@Composable
fun CountTitle(title: String, count: Int, modifier: Modifier = Modifier) {
    Row(modifier, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(title, style = Wain.Font.headline)
        Text("$count", style = Wain.Font.headline.copy(color = Wain.tertiary))
    }
}

/** What the bot said about a Waiting on you task, the desktop's `BotReply` in a sheet. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BotReplySheet(chat: SessionKey, task: SessionKey, title: String, text: String, row: SessionItem, close: () -> Unit, open: () -> Unit) {
    val store = LocalStore.current
    // A task on a machine this phone holds no row for still has its reply in the bot's log: the card's own copy stands in.
    val held = remember(task) { store.items[task] != null }
    val item = store.items[task] ?: row
    val pr = store.prMark(task, item)
    // A merge, or a held task going away, settles it: nothing left to read or open.
    val gone = (held && store.items[task] == null) || pr?.let { prStatus(it) } == "merged"
    LaunchedEffect(gone) { if (gone) close() }
    ModalBottomSheet(close, containerColor = Wain.page) {
        androidx.compose.runtime.CompositionLocalProvider(LocalImageServer provides chat.server) {
            Column(Modifier.padding(horizontal = 16.dp).padding(bottom = 32.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Text(title.ifEmpty { "Untitled" }, Modifier.weight(1f), style = Wain.Font.headline)
                    if (held && pr != null && prStatus(pr) == "ready") MergeTaskButton(task.server, task.id, item.projectPath, pr.number, pr.headRefName)
                }
                ReplyBubble(text)
                Row(
                    Modifier.height(34.dp).clip(CircleShape).background(Wain.raised).clickable(onClick = open).padding(horizontal = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text("Open task", style = Wain.Font.pill.copy(color = Wain.secondary))
                    Icon(Icons.AutoMirrored.Filled.OpenInNew, null, Modifier.size(13.dp), tint = Wain.secondary)
                }
            }
        }
    }
}

// Tasks

/**
 * A bot's tasks, which the list leaves out, grouped as the desktop Tasks tab does: pinned, then
 * waiting on the reader, a PR ready to merge, one about to be, idle, working, set-aside ones last
 * and faded. A tap opens one over the bot's chat. The bot's Library, attachments and routines sit under
 * them, and a tap on a doc, a recording or a routine opens it in place of the list.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun BotTasksSheet(
    server: String, bot: Bot, tasks: List<SessionKey>,
    /** The bot's chat, newest session first, whose pictures and recordings list under the Library. */
    chat: List<SessionKey>,
    open: (SessionKey) -> Unit, openImages: (List<Shot>, Int) -> Unit, dismiss: () -> Unit,
) {
    val store = LocalStore.current
    LaunchedEffect(Unit) {
        tasks.mapNotNull { k -> store.items[k]?.let { k.server to it.projectPath } }.toSet().forEach { (s, p) -> store.ensureMarks(s, p) }
    }

    /** The state a task files under, the desktop's `rowState`: the PR wins over working, since merging is what the reader came for. */
    fun rank(key: SessionKey, item: SessionItem): Int {
        if (store.isAsking(key)) return 0
        val pr = store.taskPr(key, item)
        if (pr != null && pr.state == "OPEN" && !pr.isDraft) {
            if (verdictOf(pr) == BotVerdict.Ready) return 1
            if (prStatus(pr) in setOf("checksRunning", "needsReview", "unknown")) return 2
        }
        if (item.busy || store.inBackground(key)) return 4
        return 3
    }

    val ranked = tasks.mapIndexedNotNull { i, k -> store.items[k]?.let { Triple(k, it, rank(k, it) to i) } }
        .sortedWith(compareBy({ it.third.first }, { it.third.second }))
    // Setting aside unpins, so the two never meet.
    val pinned = ranked.filter { it.second.pinned == true && it.second.aside != true }.map { it.first }
    val aside = ranked.filter { it.second.aside == true }.map { it.first }
    val rest = ranked.filter { it.second.aside != true && it.second.pinned != true }
    val runs = mutableListOf<List<SessionKey>>()
    if (rest.size < 3) {
        if (rest.isNotEmpty()) runs += rest.map { it.first }
    } else {
        // A run of one between two breaks reads as a heading, so single neighbours share one.
        var into: Int? = null
        for (state in 0..4) {
            val rows = rest.filter { it.third.first == state }.map { it.first }
            if (rows.isEmpty()) continue
            if (rows.size > 1) { runs += rows; into = null }
            else if (into != null) runs[into] = runs[into] + rows
            else { runs += rows; into = runs.lastIndex }
        }
    }
    if (aside.isNotEmpty()) runs += aside

    val routines = rememberBotRoutines(server, bot.id)
    var openRoutine by rememberSaveable { mutableStateOf<String?>(null) }
    val routine = openRoutine?.let { id -> routines.list.firstOrNull { it.id == id } }
    // Read again without it, the routine was deleted: back to the list. Not before a read lands,
    // or a sheet brought back after a rotation would drop the one it had open.
    LaunchedEffect(openRoutine, routine == null, routines.loaded) { if (routine == null && routines.loaded) openRoutine = null }

    val library = rememberBotLibrary(server, bot.id)
    var openEntry by rememberSaveable { mutableStateOf<String?>(null) }
    // By key off the live list, for the routine's reason: a doc the bot deleted falls back to the list.
    val entry = openEntry?.let { k -> library.entries.firstOrNull { it.key == k } }
    LaunchedEffect(openEntry, entry == null, library.library == null) { if (entry == null && library.library != null) openEntry = null }
    // A picture goes to the chat's own viewer, which the sheet would sit over.
    val opener = rememberLibraryOpener(server, view = { openEntry = it.key }, image = { dismiss(); openImages(listOf(it), 0) })

    val attachments = rememberBotAttachments(server, chat)
    var playing by rememberSaveable { mutableStateOf<String?>(null) }
    val video = playing?.let { id -> attachments.items.firstOrNull { it.id == id } }

    ModalBottomSheet(
        dismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = false), containerColor = Wain.card,
        // The details take Back for themselves, to step out to the list.
        properties = ModalBottomSheetProperties(shouldDismissOnBackPress = routine == null && entry == null && video == null),
    ) {
        BackHandler(routine != null || entry != null || video != null) { openRoutine = null; openEntry = null; playing = null }
        if (routine != null) {
            Column(Modifier.imePadding().padding(horizontal = 8.dp).padding(bottom = 24.dp).verticalScroll(rememberScrollState())) {
                RoutineDetails(routines, routine) { openRoutine = null }
            }
            return@ModalBottomSheet
        }
        if (entry != null) {
            // Not scrolled here: the view keeps its bar, and Save in it, in sight and scrolls its body.
            Column(Modifier.imePadding().padding(horizontal = 8.dp).padding(bottom = 24.dp)) {
                LibraryView(server, entry) { openEntry = null }
            }
            return@ModalBottomSheet
        }
        if (video != null) {
            Column(Modifier.padding(horizontal = 8.dp).padding(bottom = 24.dp)) { AttachmentVideo(server, video) { playing = null } }
            return@ModalBottomSheet
        }
        Column(Modifier.padding(horizontal = 8.dp).padding(bottom = 24.dp).verticalScroll(rememberScrollState())) {
            // Set-aside tasks are listed but not counted, as the desktop's Tasks tab counts.
            CountTitle("Tasks", tasks.count { store.items[it]?.aside != true }, Modifier.padding(start = 12.dp, bottom = 12.dp))
            if (tasks.isEmpty()) Text(
                "Nothing handed off yet. Work this bot starts shows up here.",
                Modifier.fillMaxWidth().padding(vertical = 32.dp).wrapContentWidth().widthIn(max = 280.dp),
                style = Wain.Font.subhead.copy(color = Wain.secondary), textAlign = TextAlign.Center,
            )
            if (pinned.isNotEmpty()) {
                Text("Pinned", Modifier.padding(start = 12.dp, bottom = 4.dp), style = Wain.Font.footnote.copy(color = Wain.secondary))
                for (k in pinned) TaskRow(server, k) { dismiss(); open(k) }
            }
            runs.forEachIndexed { i, run ->
                if (i > 0 || pinned.isNotEmpty()) Spacer(Modifier.height(16.dp))
                for (k in run) TaskRow(server, k) { dismiss(); open(k) }
            }
            // The desktop More tab's order: Library, attachments, routines.
            BotLibrary(library, opener::open)
            BotAttachments(attachments, openImages = { shots, at -> dismiss(); openImages(shots, at) }) { playing = it.id }
            BotRoutines(routines, bot.name) { openRoutine = it.id }
        }
    }
}

@Composable
private fun TaskRow(server: String, key: SessionKey, onClick: () -> Unit) {
    val store = LocalStore.current
    val item = store.items[key] ?: return
    val asking = store.isAsking(key)
    val pr = store.taskPr(key, item)
    Row(
        Modifier.fillMaxWidth().height(48.dp).alpha(if (item.aside == true) 0.3f else 1f).clip(RoundedCornerShape(Wain.Radius.md))
            .clickable(onClick = onClick).padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(Modifier.size(22.dp), contentAlignment = Alignment.Center) {
            when {
                item.busy && !asking -> Orb(OrbKind.Working)
                store.inBackground(key) && !asking -> Orb(OrbKind.Background)
                else -> BotFace(key.id, size = 22.dp)
            }
        }
        BellTitle(
            item.title.ifEmpty { "Untitled" }, store.chatSetting(key.server, key.id),
            Wain.Font.body.copy(color = if (asking) Wain.mark else Wain.text), Modifier.weight(1f),
        )
        // Asked of the bot's server, not `key`: a machine paired directly and shared too can hand the shared copy of a task that runs right here.
        if (store.items[SessionKey(server, key.id)] == null) Icon(Icons.Outlined.Dns, "Runs on ${store.name(key.server)}", Modifier.size(12.dp), tint = Wain.secondary)
        pr?.let {
            if (it.state == "OPEN" && it.checksState == "RUNNING") ChecksSpinner(14.dp) else PrGlyph(it, 14.dp)
            Text("#${it.number}", style = Wain.Font.footnote.copy(color = Wain.secondary))
        }
    }
}

/** Whether the server the bot lives on is up, for screens that act on it. */
fun com.wainhq.wain.store.Store.up(server: String) = serverState[server] == ConnState.Connected
