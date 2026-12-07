package com.wainhq.wain.ui

import androidx.compose.animation.animateContentSize
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.wainhq.wain.model.BotItem
import com.wainhq.wain.model.DiffRow
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.model.lessonKind
import com.wainhq.wain.model.unifiedDiff
import com.wainhq.wain.store.AutoMergeHint
import com.wainhq.wain.store.allBots
import com.wainhq.wain.store.deleteBot
import com.wainhq.wain.store.isCloudBot
import com.wainhq.wain.store.learnedDiff
import com.wainhq.wain.store.setBotAutoMerge
import com.wainhq.wain.store.undoLearned
import com.wainhq.wain.wire.Bot
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

// A bot's own controls (#295), drawn to the Auto merge boards in Paper ("Wain — Design System" ›
// Android — tabs): the strip under a merge card, the Learned row, Delete bot's confirm and
// Settings' Auto merge group.

/** The strip and Learned row's 14sp lines, between the type scale's footnote and subhead. */
private val line14 get() = Wain.Font.subhead.copy(fontSize = 14.sp, lineHeight = 20.sp)

/**
 * Under an open PR's merge card in a bot's chat, outside it: the bot's Auto merge switch and what
 * it is for, until the reader turns it on once or picks Don't show again. Read when drawn, so the
 * card it was turned on under keeps it and later cards do not. Absent where the bot's agent takes
 * no such permission (`autoMerge` null). The desktop's `AutoMergeHint`.
 */
@Composable
fun AutoMergeStrip(server: String, bot: Bot) {
    val store = LocalStore.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var hidden by remember { mutableStateOf(AutoMergeHint.hidden(context)) }
    // Turned on here, so this strip stays to show it took.
    var here by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf(false) }
    val on = bot.autoMerge == true
    LaunchedEffect(on) { if (on) AutoMergeHint.hide(context) }
    if (bot.autoMerge == null || hidden || (on && !here)) return
    fun toggle(next: Boolean) {
        error = false
        // Hidden for later cards by the effect above, once the write lands.
        if (next) here = true
        scope.launch { runCatching { store.setBotAutoMerge(server, bot, next) }.onFailure { here = false; error = true } }
    }
    Column(Modifier.fillMaxWidth().padding(start = 16.dp)) {
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(
                when {
                    error -> "Couldn't change Auto merge"
                    on -> "Next time, 👍 finished work and your bot takes it from there"
                    else -> "Let your bot merge work you've approved"
                },
                Modifier.weight(1f),
                style = line14.copy(color = if (error) Wain.destructive else if (on) Wain.text else Wain.secondary),
            )
            PickSwitch(on, set = ::toggle)
        }
        if (!here) Text(
            "Don't show again",
            Modifier.heightIn(min = 48.dp).clickable { AutoMergeHint.hide(context); hidden = true }.padding(vertical = 14.dp),
            style = line14.copy(color = Wain.text, fontWeight = FontWeight.Medium),
        )
    }
}

/**
 * What a turn taught the bot, one file a line: the kind in grey, then the summary. A tap opens the
 * change beneath (`bot_learned_diff`), and Undo lives only there, under it (`bot_undo_learned`),
 * which reverts that one file and tells the bot. The desktop's `LearnedLine`.
 */
@Composable
fun LearnedRow(key: SessionKey, item: BotItem.Learned) {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    var rows by remember { mutableStateOf<List<DiffRow>?>(null) }
    var open by remember { mutableStateOf(false) }
    var reading by remember { mutableStateOf(false) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    fun toggle() {
        if (open) { open = false; return }
        if (rows != null) { open = true; return }
        if (reading) return
        reading = true
        error = null
        scope.launch {
            try {
                val d = store.learnedDiff(key, item.commit, item.lesson.path)
                rows = withContext(Dispatchers.Default) { unifiedDiff(d.before, d.after) }
                open = true
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                error = e.message ?: "The change couldn't be read."
            } finally {
                reading = false
            }
        }
    }

    Column(Modifier.fillMaxWidth().animateContentSize(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(
            Modifier.heightIn(min = 48.dp).clip(RoundedCornerShape(6.dp)).clickable(onClickLabel = if (open) "Hide change" else "Show change", onClick = ::toggle),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(lessonKind(item.lesson), style = Wain.Font.subhead.copy(color = Wain.tertiary))
            Text(
                item.lesson.summary, Modifier.weight(1f, fill = false), maxLines = if (open) Int.MAX_VALUE else 1, overflow = TextOverflow.Ellipsis,
                style = Wain.Font.subhead.copy(
                    color = Wain.text.copy(alpha = if (item.undone) 0.5f else 0.8f),
                    textDecoration = if (item.undone) TextDecoration.LineThrough else null,
                ),
            )
            if (reading) CircularProgressIndicator(Modifier.size(12.dp), color = Wain.tertiary, strokeWidth = 1.5.dp)
        }
        error?.let { Text(sentence(it), style = Wain.Font.footnote.copy(color = Wain.destructive)) }
        val r = rows
        if (open && r != null) {
            LessonDiff(item.lesson.path, r)
            if (item.undone) Text("Undone", style = Wain.Font.footnote.copy(color = Wain.tertiary))
            else Row(
                Modifier.heightIn(min = 48.dp).clip(RoundedCornerShape(6.dp)).clickable(enabled = !busy) {
                    busy = true
                    error = null
                    scope.launch {
                        runCatching { store.undoLearned(key, item.commit, item.lesson.path) }
                            .onFailure { error = "Couldn't undo it. ${it.message.orEmpty()}".trim() }
                        busy = false
                    }
                }.padding(end = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                val tint = if (busy) Wain.tertiary else Wain.secondary
                Glyph24(16.dp) { strokeGlyph(UNDO, tint, 2f) }
                Text(if (busy) "Undoing…" else "Undo", style = line14.copy(color = tint, fontWeight = FontWeight.Medium))
            }
        }
    }
}

/**
 * A lesson's change in a well: its path, then each changed line tinted, with no line numbers,
 * since a rule or a memory is read as words rather than found by line.
 */
@Composable
private fun LessonDiff(path: String, rows: List<DiffRow>) {
    val code = Wain.Font.code
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.tile)).background(Wain.card).padding(vertical = 8.dp)) {
        Text(path, Modifier.padding(start = 12.dp, end = 12.dp, bottom = 6.dp), style = code.copy(color = Wain.tertiary), maxLines = 1, overflow = TextOverflow.Ellipsis)
        if (rows.isEmpty()) Text("No line changes", Modifier.padding(horizontal = 12.dp), style = code.copy(color = Wain.tertiary))
        SelectionContainer {
            Column {
                for (row in rows) when (row) {
                    is DiffRow.Line -> {
                        val tint = when (row.sign) { '+' -> Wain.add; '-' -> Wain.destructive; else -> Wain.secondary }
                        Text(
                            "${if (row.sign == '-') '−' else row.sign} ${row.text}",
                            Modifier.fillMaxWidth().background(if (row.sign == ' ') Color.Transparent else tint.copy(alpha = 0.1f))
                                .padding(horizontal = 12.dp, vertical = 2.dp),
                            style = code.copy(color = tint),
                        )
                    }
                    is DiffRow.Gap -> Text(
                        "⋯ ${row.count} unchanged ${if (row.count == 1) "line" else "lines"}",
                        Modifier.padding(horizontal = 12.dp, vertical = 2.dp), style = code.copy(color = Wain.tertiary),
                    )
                    DiffRow.NoNewline -> {}
                }
            }
        }
    }
}

/** The desktop's confirm, word for word: the server settles the bot's open chat itself. */
@Composable
fun DeleteBotConfirm(server: String, bot: Bot, close: () -> Unit) {
    val store = LocalStore.current
    val haptics = LocalHapticFeedback.current
    AlertDialog(
        onDismissRequest = close,
        containerColor = Wain.page,
        title = { Text("Delete ${bot.name}?", style = Wain.Font.headline.copy(fontSize = 24.sp, lineHeight = 32.sp, fontWeight = FontWeight.Normal)) },
        text = {
            val gone = "Its instructions and memory go with it, and its chat is settled."
            // A bot on Cloud takes its machine with it (#258).
            Text(if (store.isCloudBot(server)) "$gone Its Cloud machine and everything on it go too." else gone, style = line14.copy(color = Wain.secondary))
        },
        confirmButton = {
            TextButton({
                close()
                // The store's scope: the row, and this dialog with it, leaves the list before the reply lands.
                store.scope.launch {
                    runCatching { store.deleteBot(server, bot) }.onFailure {
                        store.lastError = it.message
                        haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    }
                }
            }) { Text("Delete", style = line14.copy(color = Wain.destructive, fontWeight = FontWeight.Medium)) }
        },
        dismissButton = { TextButton(close) { Text("Cancel", style = line14.copy(fontWeight = FontWeight.Medium)) } },
    )
}

/**
 * Each bot's Auto merge switch, the same one under its chat's merge cards: the desktop's Settings →
 * Agents → Auto merge. Only bots whose agent takes the permission are listed.
 */
@Composable
fun BotAutoMergeGroup() {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    val bots = store.allBots.filter { it.second.autoMerge != null }
    if (bots.isEmpty()) return
    var failed by remember { mutableStateOf<String?>(null) }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        GroupLabel("Auto merge")
        RowGroup {
            bots.forEachIndexed { i, (server, bot) ->
                if (i > 0) RowDivider(inset = 56.dp)
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = 16.dp, end = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    BotFace(bot, 28.dp)
                    Column(Modifier.weight(1f)) {
                        Text(bot.name, style = Wain.Font.body, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        // Two servers can each hold a bot of one name.
                        if (store.live.size > 1) Text(store.name(server), style = Wain.Font.footnote.copy(color = Wain.tertiary), maxLines = 1)
                        if (failed == "$server ${bot.id}") Text("Couldn't change Auto merge", style = Wain.Font.footnote.copy(color = Wain.destructive))
                    }
                    PickSwitch(bot.autoMerge == true) { on ->
                        failed = null
                        scope.launch { runCatching { store.setBotAutoMerge(server, bot, on) }.onFailure { failed = "$server ${bot.id}" } }
                    }
                }
            }
        }
        GroupLabel("Lets a bot merge work you approve with 👍.")
    }
}

private const val UNDO = "M9 14 4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 0 11H11"
