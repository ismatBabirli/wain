package com.wainhq.wain.ui

import android.text.format.DateFormat
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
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
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.wainhq.wain.model.RoutinePlaces
import com.wainhq.wain.model.nextRunLabel
import com.wainhq.wain.model.scheduleLabel
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.store.Store
import com.wainhq.wain.store.deleteRoutine
import com.wainhq.wain.store.routines
import com.wainhq.wain.store.setRoutinePaused
import com.wainhq.wain.store.updateRoutine
import com.wainhq.wain.wire.Routine
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.Date

// A bot's routines in its Tasks sheet: the desktop's RoutinesSection.tsx, list and details.

/**
 * One bot's routines as its Tasks sheet holds them, read on open, on every `routines_changed`, on
 * the server coming back, which may have missed one, and once a minute as the desktop does. Pause,
 * delete and save each answer whether they went through; one that fails leaves its reason in
 * [error] until the next succeeds.
 */
@Stable
class BotRoutinesModel(private val store: Store, val server: String, val botId: String) {
    var list by mutableStateOf<List<Routine>>(emptyList())
        private set
    /** A read has landed, so a routine missing from [list] is really gone. */
    var loaded by mutableStateOf(false)
        private set
    var error by mutableStateOf<String?>(null)
        private set
    /** The clock "Next in" is read against, ticking once a minute. */
    var now by mutableLongStateOf(System.currentTimeMillis())
        internal set
    // Ranked once, as the Routines tab ranks them, so a flipped switch leaves its row where it is.
    private val places = RoutinePlaces()

    suspend fun read() {
        store.routines(server, botId)?.let {
            places.read(server, it)
            list = places.order(it, { server }) { r -> r }
            loaded = true
        }
    }

    /** The switch moves at once and goes back where the server refused, or never answered. */
    suspend fun setPaused(r: Routine, paused: Boolean): Boolean {
        fun set(to: Boolean) { list = list.map { if (it.id == r.id) it.copy(paused = to) else it } }
        set(paused)
        val ok = act(if (paused) "Couldn't pause it" else "Couldn't resume it") { store.setRoutinePaused(server, r.id, paused) }
        if (!ok) set(r.paused)
        return ok
    }

    suspend fun delete(r: Routine) = act("Couldn't delete it") { store.deleteRoutine(server, r.id) }

    suspend fun save(r: Routine, name: String, prompt: String) = act("Couldn't save it") {
        store.updateRoutine(server, r.id, name, prompt)?.let { saved -> list = list.map { if (it.id == saved.id) saved else it } }
    }

    private suspend fun act(failed: String, block: suspend () -> Unit): Boolean {
        val ok = try {
            block()
            error = null
            true
        } catch (e: Exception) {
            error = "$failed. ${sentence(e.message ?: "The server didn't answer.")}"
            false
        }
        read()
        return ok
    }
}

/** The routines of `botId` on `server`, kept fresh while the sheet is up. */
@Composable
fun rememberBotRoutines(server: String, botId: String): BotRoutinesModel {
    val store = LocalStore.current
    val model = remember(server, botId) { BotRoutinesModel(store, server, botId) }
    val up = store.serverState[server] == ConnState.Connected
    LaunchedEffect(model, store.routinesRevision, up) {
        while (true) {
            model.read()
            delay(60_000)
        }
    }
    LaunchedEffect(model) {
        while (true) {
            model.now = System.currentTimeMillis()
            delay(60_000 - model.now % 60_000)
        }
    }
    return model
}

/**
 * The Routines section under a bot's tasks: a row per routine with its schedule and next run. The
 * switch turns one off and on, a long press deletes it, and a tap opens it in [RoutineDetails].
 * Drawn only with one in it, as the desktop's More tab draws its sections.
 */
@Composable
fun BotRoutines(model: BotRoutinesModel, botName: String, open: (Routine) -> Unit) {
    if (model.list.isEmpty()) return
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    val haptics = LocalHapticFeedback.current
    var deleting by remember { mutableStateOf<Routine?>(null) }
    val up = store.serverState[model.server] == ConnState.Connected
    Column {
        // The sheet's Pinned heading, so it reads as one more of the sheet's sections.
        Text("Routines", Modifier.padding(start = 12.dp, top = 20.dp, bottom = 4.dp), style = Wain.Font.footnote.copy(color = Wain.secondary))
        model.error?.let {
            Text(it, Modifier.padding(start = 12.dp, end = 12.dp, bottom = 4.dp), style = Wain.Font.footnote.copy(color = Wain.destructive))
        }
        for (r in model.list) RoutineRow(
            r, model.now, up,
            onOpen = { open(r) },
            onPause = { paused ->
                scope.launch { if (!model.setPaused(r, paused)) haptics.performHapticFeedback(HapticFeedbackType.Reject) }
            },
            onDelete = { deleting = r },
        )
    }
    deleting?.let { r ->
        DeleteRoutineDialog(r.name, botName, dismiss = { deleting = null }) {
            deleting = null
            scope.launch { haptics.performHapticFeedback(if (model.delete(r)) HapticFeedbackType.Confirm else HapticFeedbackType.Reject) }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun RoutineRow(r: Routine, now: Long, up: Boolean, onOpen: () -> Unit, onPause: (Boolean) -> Unit, onDelete: () -> Unit) {
    val haptics = LocalHapticFeedback.current
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).clip(RoundedCornerShape(Wain.Radius.md))
            .combinedClickable(onClickLabel = "Open ${r.name}", onClick = onOpen, onLongClick = {
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                onDelete()
            })
            .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(Icons.Outlined.Schedule, null, Modifier.size(20.dp).alpha(if (r.paused) 0.5f else 1f), tint = Wain.secondary)
        Column(Modifier.weight(1f)) {
            Text(r.name, style = Wain.Font.body.copy(color = if (r.paused) Wain.secondary else Wain.text), maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(
                "${scheduleLabel(r)} · ${nextRunText(r, now)}", style = Wain.Font.footnote.copy(color = Wain.secondary),
                maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
        }
        // The row opens on a tap, so the switch keeps its own.
        RoutineSwitch(r, up, onPause)
    }
}

/** A routine's on switch, the Routines tab's and the Tasks sheet's alike. [pause] is given the new paused state. */
@Composable
fun RoutineSwitch(r: Routine, enabled: Boolean, pause: (Boolean) -> Unit) {
    val haptics = LocalHapticFeedback.current
    Switch(
        !r.paused, { on -> haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove); pause(!on) },
        enabled = enabled,
        colors = SwitchDefaults.colors(checkedTrackColor = Wain.add, checkedThumbColor = Wain.onColor, checkedBorderColor = Wain.add,
            uncheckedTrackColor = Wain.page, uncheckedThumbColor = Wain.tertiary, uncheckedBorderColor = Wain.tertiary),
        modifier = Modifier.semantics { contentDescription = if (r.paused) "Turn on ${r.name}" else "Turn off ${r.name}" },
    )
}

/** Asks before a routine goes, since only its bot can set it up again. */
@Composable
fun DeleteRoutineDialog(name: String, botName: String, dismiss: () -> Unit, delete: () -> Unit) {
    AlertDialog(
        onDismissRequest = dismiss,
        containerColor = Wain.card,
        title = { Text("Delete $name?", style = Wain.Font.headline) },
        text = { Text("$botName stops running it. Ask the bot to set it up again.", style = Wain.Font.subhead.copy(color = Wain.secondary)) },
        confirmButton = { TextButton(delete) { Text("Delete", color = Wain.destructive) } },
        dismissButton = { TextButton(dismiss) { Text("Cancel", color = Wain.secondary) } },
    )
}

/** "Next in 34m", "Next 9:00 AM tomorrow", in the phone's own time format. */
@Composable
fun nextRunText(r: Routine, now: Long): String {
    val context = LocalContext.current
    return nextRunLabel(r, now, { DateFormat.getTimeFormat(context).format(Date(it)) }, { DateFormat.format("MMM d", it).toString() })
}

/**
 * One routine, drawn over the whole Tasks sheet in place of its list: name and instructions to edit,
 * the schedule to read. Edits are kept here until Save, so a bot changing the routine meanwhile shows
 * through only on fields the reader has not touched.
 */
@Composable
fun RoutineDetails(model: BotRoutinesModel, routine: Routine, back: () -> Unit) {
    val scope = rememberCoroutineScope()
    val haptics = LocalHapticFeedback.current
    // Null is untouched: the routine's own value shows, and moves with it.
    var name by rememberSaveable(routine.id) { mutableStateOf<String?>(null) }
    var prompt by rememberSaveable(routine.id) { mutableStateOf<String?>(null) }
    var saving by remember(routine.id) { mutableStateOf(false) }
    val shownName = name ?: routine.name
    val shownPrompt = prompt ?: routine.prompt
    val changed = shownName.trim() != routine.name || shownPrompt.trim() != routine.prompt
    val valid = shownName.isNotBlank() && shownPrompt.isNotBlank()
    val ready = changed && valid && !saving

    fun save() {
        if (!ready) return
        saving = true
        scope.launch {
            val ok = model.save(routine, shownName, shownPrompt)
            saving = false
            haptics.performHapticFeedback(if (ok) HapticFeedbackType.Confirm else HapticFeedbackType.Reject)
            if (ok) { name = null; prompt = null }
        }
    }

    Column {
        Row(Modifier.padding(start = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back", tint = Wain.text) }
            Text("Routines", style = Wain.Font.subhead.copy(color = Wain.secondary))
        }
        Column(Modifier.padding(horizontal = 12.dp).padding(top = 8.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Field("Name") {
                BasicTextField(
                    shownName, { name = it }, Modifier.fillMaxWidth().semantics { contentDescription = "Name" },
                    textStyle = Wain.Font.body, singleLine = true, cursorBrush = SolidColor(Wain.text),
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                )
            }
            // A routine's prompt is usually a paragraph or a checklist, so the box starts tall and grows with it.
            Field("Instructions") {
                BasicTextField(
                    shownPrompt, { prompt = it }, Modifier.fillMaxWidth().heightIn(min = 112.dp).semantics { contentDescription = "Instructions" },
                    textStyle = Wain.Font.body, cursorBrush = SolidColor(Wain.text),
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                )
            }
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Schedule", style = Wain.Font.footnote.copy(color = Wain.secondary))
                Text("${scheduleLabel(routine)} · ${nextRunText(routine, model.now)}", style = Wain.Font.body)
            }
            model.error?.let { Text(it, style = Wain.Font.footnote.copy(color = Wain.destructive)) }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                val fill = if (ready || saving) Wain.primary else Wain.primary.copy(alpha = 0.45f)
                Box(
                    Modifier.height(40.dp).clip(CircleShape).background(fill)
                        .clickable(enabled = ready, onClick = ::save).padding(horizontal = 16.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    if (saving) CircularProgressIndicator(Modifier.size(18.dp), color = Wain.onPrimary, strokeWidth = 2.dp)
                    else Text("Save changes", style = Wain.Font.pill.copy(color = Wain.onPrimary))
                }
                if (changed) Box(
                    Modifier.height(40.dp).clip(CircleShape).clickable(enabled = !saving) { name = null; prompt = null }.padding(horizontal = 16.dp),
                    contentAlignment = Alignment.Center,
                ) { Text("Discard", style = Wain.Font.pill.copy(color = Wain.secondary)) }
            }
        }
    }
}

/** A labelled box for one of the details' fields. */
@Composable
private fun Field(label: String, content: @Composable () -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(label, style = Wain.Font.footnote.copy(color = Wain.secondary))
        Box(Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.md)).background(Wain.raised).padding(horizontal = 12.dp, vertical = 10.dp)) {
            content()
        }
    }
}
