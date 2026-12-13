package com.wainhq.wain.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Paint
import android.graphics.Typeface
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.accessibility.AccessibilityManager
import androidx.activity.compose.BackHandler
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.outlined.Article
import androidx.compose.material.icons.filled.Dns
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.automirrored.outlined.Login
import androidx.compose.material.icons.outlined.Cloud
import androidx.compose.material.icons.outlined.ContentPaste
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Error
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.Keyboard
import androidx.compose.material.icons.outlined.KeyboardHide
import androidx.compose.material.icons.outlined.StopCircle
import androidx.compose.material.icons.outlined.Terminal
import androidx.compose.material.icons.outlined.WifiOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.ClipboardManager as ComposeClipboard
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.wainhq.wain.model.ExtraKey
import com.wainhq.wain.model.isTerminalReply
import com.wainhq.wain.model.Item
import com.wainhq.wain.model.Picks
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.model.TerminalInfo
import com.wainhq.wain.model.TerminalMark
import com.wainhq.wain.model.TerminalStatus
import com.wainhq.wain.model.addingQuote
import com.wainhq.wain.model.backgroundSummary
import com.wainhq.wain.model.backgroundTerminals
import com.wainhq.wain.model.ownTerminals
import com.wainhq.wain.model.pasteNeedsAsk
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.model.CloudText
import com.wainhq.wain.store.Analytics
import com.wainhq.wain.store.CloudStart
import com.wainhq.wain.store.Store
import com.wainhq.wain.store.TerminalFeed
import com.wainhq.wain.store.TerminalState
import com.wainhq.wain.store.attachTerminal
import com.wainhq.wain.store.detachTerminal
import com.wainhq.wain.store.endTerminal
import com.wainhq.wain.store.openTerminal
import com.wainhq.wain.store.resizeTerminal
import com.wainhq.wain.store.stopTerminal
import com.wainhq.wain.store.takeoverTerminal
import com.wainhq.wain.store.terminalInput
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.roundToInt
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.connectbot.terminal.ModifierManager
import org.connectbot.terminal.SelectionController
import org.connectbot.terminal.Terminal
import org.connectbot.terminal.TerminalEmulator
import org.connectbot.terminal.TerminalEmulatorFactory
import org.connectbot.terminal.VTermKey

// The built-in terminal on the phone (#271): "Wain — Design System" › "iPhone — tabs" › "Built-in terminal",
// boards 16 to 25, drawn in Android's own controls. The iPhone's TerminalScreen.swift is its twin.

/** Opens one of the session's terminals full screen: a transcript row's Open. */
val LocalOpenTerminal = staticCompositionLocalOf<((String) -> Unit)?> { null }

/** #270's terminal colours, the same sixteen as the desktop and the iPhone. */
private object TerminalTheme {
    private fun argb(rgb: Long) = (0xFF000000 or rgb).toInt()
    val light = longArrayOf(0x1B1B1B, 0xBE2323, 0x007535, 0x8E5A00, 0x0062BF, 0x90349E, 0x006F80, 0x656565,
        0x606060, 0xB70002, 0x006E28, 0x874E00, 0x004CBB, 0x881998, 0x006A7D, 0x484848).map(::argb).toIntArray()
    val dark = longArrayOf(0x9B9B9B, 0xFD736D, 0x52CD86, 0xEEC55E, 0x67B0F9, 0xD689E3, 0x56D2DF, 0xD1D1D1,
        0xA6A6A6, 0xFF948C, 0x6FE79F, 0xF9DD73, 0x8CCAFF, 0xECA7F6, 0x80EBF7, 0xFAFAFA).map(::argb).toIntArray()
    val selection get() = if (Wain.dark) Color(0x2E67B0F9) else Color(0x290062BF)
    /** The key row and its keys (board 18): white keys on the selected grey, grey keys on the dark card. */
    val row get() = if (Wain.dark) Color(0xFF1A1A1A) else Color(0xFFEBEBEB)
    val key get() = if (Wain.dark) Color(0xFF404040) else Color(0xFFFFFFFF)
}

/** Cell size in px for a monospace font of `sizePx`, measured as termlib measures it. */
private fun cell(sizePx: Float): Pair<Float, Float> {
    val p = Paint().apply { typeface = Typeface.MONOSPACE; textSize = sizePx }
    val m = p.fontMetrics
    return p.measureText("M") to ceil(m.descent - m.ascent).coerceAtLeast(1f)
}

/** This phone's own grid in `size` px at its own text size: what it asks for while it drives. */
private fun grid(size: IntSize, sizePx: Float): Pair<Int, Int> {
    val (w, h) = cell(sizePx)
    return (size.width / w).toInt().coerceAtLeast(20) to (size.height / h).toInt().coerceAtLeast(5)
}

private fun Store.agentName(key: SessionKey): String = items[key]?.harness?.let { Picks.agentLabels[it] } ?: "The agent"
private fun Store.terminalPlace(key: SessionKey): String = "${items[key]?.title?.ifEmpty { null } ?: "Task"} · ${name(key.server)}"
private fun drivesHere(t: TerminalInfo, s: TerminalState) = t.driver == null || t.driver.client == s.client

// The way in (board 16)

/** The title bar's terminal button beside Local servers, with the count; yellow while one needs the reader. */
@Composable
fun TerminalsButton(key: SessionKey, open: () -> Unit) {
    val store = LocalStore.current
    val list = store.terminals.list(key)
    if (store.connection(key.server)?.welcome?.terminals == null && list.isEmpty()) return
    // The count covers the reader's own terminals only (#425): background
    // runs never add one, and a background run needing the reader is the
    // chat card's to raise, not this button's.
    val own = ownTerminals(list)
    val needsYou = own.any { it.needsYou }
    Row(
        Modifier.heightIn(min = 48.dp).widthIn(min = 48.dp).clip(CircleShape).clickable(onClick = open)
            .semantics {
                contentDescription = "Terminals"
                stateDescription = when {
                    needsYou -> "${own.size}, one needs you"
                    own.isEmpty() -> ""
                    else -> "${own.size} open"
                }
            }
            .padding(horizontal = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(3.dp, Alignment.CenterHorizontally),
    ) {
        Icon(Icons.Outlined.Terminal, null, Modifier.size(22.dp), tint = if (needsYou) Wain.mark else Wain.text)
        if (own.isNotEmpty()) Text("${own.size}", style = Wain.Font.footnoteStrong.copy(color = if (needsYou) Wain.mark else Wain.text))
    }
}

/**
 * A card over the dock for each background run that needs the reader (#425):
 * Open terminal lands on that run full screen, where a password can be typed
 * without it entering the chat. Raising it is the card's job — a background
 * run never raises its own screen.
 */
@Composable
fun TerminalNeedsYouCards(key: SessionKey, open: (String) -> Unit) {
    val store = LocalStore.current
    val runs = store.terminals.list(key).filter { it.background && it.needsYou }
    if (runs.isEmpty()) return
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        runs.forEach { t ->
            val command = t.command?.text ?: t.agent?.command
            val first = command?.split(Regex("\\s+"))?.firstOrNull() ?: t.title
            val title = if (t.waiting == "password") "$first needs your password" else "$first needs you"
            Column(
                Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.group)).background(Wain.well)
                    .border(1.dp, Wain.hairline, RoundedCornerShape(Wain.Radius.group))
                    .padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 16.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Icon(Icons.Outlined.Terminal, null, Modifier.size(16.dp), tint = Wain.text)
                    Text(title, style = Wain.Font.subhead.copy(fontWeight = FontWeight.SemiBold), maxLines = 2)
                }
                Text(command?.let { "$it asks for your password." } ?: "A command asks for your password.", style = Wain.Font.body)
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Icon(Icons.Filled.Dns, null, Modifier.size(14.dp), tint = Wain.secondary)
                    Text("in a background terminal on ${store.name(key.server)}", style = Wain.Font.footnote.copy(color = Wain.secondary))
                }
                Row(
                    Modifier.heightIn(min = 40.dp).clip(RoundedCornerShape(Wain.Radius.md)).background(Wain.primary)
                        .clickable { open(t.id) }
                        .semantics { contentDescription = "Open terminal" }
                        .padding(horizontal = 16.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp),
                ) {
                    Icon(Icons.Outlined.Terminal, null, Modifier.size(16.dp), tint = Wain.onPrimary)
                    Text("Open terminal", style = Wain.Font.pill.copy(color = Wain.onPrimary))
                }
            }
            Text(
                "Open terminal goes straight to this run in Background terminals. You type there; your password stays out of chat.",
                Modifier.padding(horizontal = 4.dp),
                style = Wain.Font.footnote.copy(color = Wain.secondary),
            )
        }
    }
}

/** The session's terminals, the one that needs the reader first; New opens one in its folder. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TerminalListSheet(key: SessionKey, current: String?, pick: (String) -> Unit, dismiss: () -> Unit) {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    val all = store.terminals.list(key)
    val list = ownTerminals(all)
    val backgrounds = backgroundTerminals(all)
    var expandedBackground by remember { mutableStateOf(false) }
    val agent = store.agentName(key)
    var error by remember { mutableStateOf<String?>(null) }
    var opening by remember { mutableStateOf(false) }
    val config = LocalConfiguration.current
    val density = LocalDensity.current

    fun new() {
        opening = true
        // The screen it opens on sends its real size once laid out; this is near enough to start the shell.
        val px = with(density) { TerminalState.BASE_SIZE.sp.toPx() }
        val (cols, rows) = grid(IntSize(with(density) { (config.screenWidthDp.dp - 36.dp).roundToPx() },
            with(density) { (config.screenHeightDp.dp * 0.6f).roundToPx() }), px)
        scope.launch {
            try { pick(store.openTerminal(key, cols, rows).id) } catch (e: Exception) { error = sentence(e.message ?: "Couldn't open a terminal") }
            opening = false
        }
    }

    ModalBottomSheet(dismiss, containerColor = Wain.card) {
        Column(Modifier.fillMaxWidth().heightIn(min = 320.dp).padding(bottom = 24.dp)) {
            Row(Modifier.fillMaxWidth().padding(start = 20.dp, end = 16.dp, bottom = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text("Terminals", Modifier.semantics { heading() }, style = Wain.Font.headline)
                    Text(store.terminalPlace(key), style = Wain.Font.footnote.copy(color = Wain.secondary), maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                Row(
                    Modifier.heightIn(min = 40.dp).clip(CircleShape).background(Wain.raised).clickable(enabled = !opening, onClick = ::new)
                        .semantics { contentDescription = "New terminal" }.padding(horizontal = 14.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    if (opening) CircularProgressIndicator(Modifier.size(16.dp), color = Wain.secondary, strokeWidth = 2.dp)
                    else Icon(Icons.Filled.Add, null, Modifier.size(18.dp), tint = Wain.text)
                    Text("New", style = Wain.Font.pill)
                }
            }
            error?.let { Text(it, Modifier.padding(horizontal = 20.dp).padding(bottom = 8.dp), style = Wain.Font.footnote.copy(color = Wain.destructive)) }
            if (all.isEmpty()) {
                Column(Modifier.fillMaxWidth().padding(top = 32.dp, bottom = 48.dp, start = 24.dp, end = 24.dp),
                    horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Icon(Icons.Outlined.Terminal, null, Modifier.size(36.dp), tint = Wain.tertiary)
                    Text("No terminals yet", Modifier.padding(top = 8.dp), style = Wain.Font.headline)
                    Text("New opens one on ${store.name(key.server)}. When the agent runs something in the background, it shows up here under Background terminals.",
                        Modifier.widthIn(max = 300.dp), style = Wain.Font.subhead.copy(color = Wain.secondary), textAlign = TextAlign.Center)
                }
            } else {
                Column(Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 16.dp)) {
                    if (list.isEmpty()) {
                        Text("No terminals of yours. New opens one on ${store.name(key.server)}.",
                            Modifier.padding(horizontal = 12.dp, vertical = 12.dp),
                            style = Wain.Font.subhead.copy(color = Wain.secondary))
                    } else {
                        RowGroup {
                            list.forEachIndexed { i, t ->
                                if (i > 0) RowDivider(52.dp)
                                TerminalRow(t, agent, t.id == current, { pick(t.id) }) {
                                    scope.launch { runCatching { store.endTerminal(key.server, t.id) }.onFailure { error = sentence(it.message ?: "Couldn't end it") } }
                                }
                            }
                        }
                        Text("Touch and hold a row to end it.", Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                            style = Wain.Font.footnote.copy(color = Wain.tertiary))
                    }
                    if (backgrounds.isNotEmpty()) {
                        Spacer(Modifier.height(12.dp))
                        Column(
                            Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.group)).background(Wain.raised),
                        ) {
                            BackgroundTile(backgrounds, expandedBackground) { expandedBackground = !expandedBackground }
                            if (expandedBackground) {
                                backgrounds.forEach { t ->
                                    RowDivider(52.dp)
                                    TerminalRow(t, agent, t.id == current, { pick(t.id) }, background = true) {}
                                }
                            }
                        }
                        Text("The agent's runs live under Background terminals. They never add a terminal or a count; open one to read along.",
                            Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                            style = Wain.Font.footnote.copy(color = Wain.tertiary))
                    }
                }
            }
        }
    }
}

/**
 * The Background terminals tile (#425): TalkBack reads its title with the summary
 * as state — "1 needs you, sudo apt install ffmpeg" — as a button.
 */
@Composable
private fun BackgroundTile(runs: List<TerminalInfo>, expanded: Boolean, toggle: () -> Unit) {
    val needs = runs.any { it.needsYou }
    Row(
        Modifier.fillMaxWidth().heightIn(min = 60.dp).clickable(onClick = toggle)
            .semantics {
                contentDescription = "Background terminals"
                stateDescription = backgroundSummary(runs, ",")
                role = Role.Button
            }
            .padding(start = 16.dp, end = 14.dp, top = 10.dp, bottom = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(Modifier.width(20.dp), Alignment.Center) {
            if (needs) Box(Modifier.size(8.dp).clip(CircleShape).background(Wain.mark))
            else Icon(Icons.Outlined.Terminal, null, Modifier.size(20.dp), tint = Wain.secondary)
        }
        Column(Modifier.weight(1f)) {
            Text("Background terminals", style = Wain.Font.body, maxLines = 1)
            Text(backgroundSummary(runs), style = Wain.Font.footnote.copy(color = if (needs) Wain.mark else Wain.secondary), maxLines = 1)
        }
        Icon(if (expanded) Icons.Filled.KeyboardArrowDown else Icons.AutoMirrored.Filled.KeyboardArrowRight, null, Modifier.size(18.dp), tint = Wain.tertiary)
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TerminalRow(t: TerminalInfo, agent: String, current: Boolean, open: () -> Unit, background: Boolean = false, end: () -> Unit) {
    var menu by remember { mutableStateOf(false) }
    val failed = t.ended == null && t.command == null && (t.lastExit ?: 0) != 0
    Box {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 60.dp).combinedClickable(onClick = open, onLongClick = { menu = true })
                .semantics(mergeDescendants = true) { contentDescription = t.spoken(agent) }
                .padding(start = 16.dp, end = 14.dp, top = 10.dp, bottom = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Icon(Icons.Outlined.Terminal, null, Modifier.size(20.dp), tint = if (t.needsYou) Wain.mark else Wain.secondary)
            Column(Modifier.weight(1f)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(t.title, Modifier.weight(1f, fill = false), style = Wain.Font.body, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    t.ports.firstOrNull()?.let { Text(":$it", style = Wain.Font.code.copy(color = Wain.secondary)) }
                }
                Text(if (background) t.backgroundSubtitle else t.subtitle(agent), style = Wain.Font.footnote.copy(color = if (t.needsYou) Wain.mark else if (failed) Wain.destructive else Wain.secondary), maxLines = 1)
            }
            if (t.byAgent) AgentStar(14.dp, Wain.secondary)
            if (t.command != null && !t.isEnded) RunningRing(14.dp)
            else if (failed) Icon(Icons.Filled.Error, null, Modifier.size(18.dp), tint = Wain.destructive)
            if (current) Icon(Icons.Filled.Check, "Showing", Modifier.size(18.dp), tint = Wain.text)
        }
        if (!background) DropdownMenu(menu, { menu = false }, containerColor = Wain.raised) {
            DropdownMenuItem(text = { Text(if (t.isEnded) "Close" else "End", style = Wain.Font.body.copy(color = Wain.destructive)) },
                onClick = { menu = false; end() })
        }
    }
}

/** The agent's mark: an eight-spoked star, Paper's, never colour alone. */
@Composable
fun AgentStar(size: Dp, tint: Color) {
    Canvas(Modifier.size(size)) {
        val s = this.size.width / 24f
        val w = maxOf(1.6f * density, 2.6f * s)
        for ((a, b) in listOf((12f to 3f) to (12f to 21f), (3f to 12f) to (21f to 12f), (5.6f to 5.6f) to (18.4f to 18.4f), (18.4f to 5.6f) to (5.6f to 18.4f)))
            drawLine(tint, Offset(a.first * s, a.second * s), Offset(b.first * s, b.second * s), w, StrokeCap.Round)
    }
}

/** A command running: a ring with a turning arc, still where the phone removes animations. */
@Composable
fun RunningRing(size: Dp) {
    val still = android.provider.Settings.Global.getFloat(LocalContext.current.contentResolver,
        android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
    val turn by rememberInfiniteTransition(label = "ring").animateFloat(0f, 360f, infiniteRepeatable(tween(1000, easing = LinearEasing), RepeatMode.Restart), label = "turn")
    val track = Wain.dim
    val arc = Wain.secondary
    Canvas(Modifier.size(size)) {
        val w = 2.dp.toPx()
        drawCircle(track, style = Stroke(w), radius = this.size.minDimension / 2 - w / 2)
        drawArc(arc, if (still) -90f else turn - 90f, 90f, false, style = Stroke(w, cap = StrokeCap.Round),
            topLeft = Offset(w / 2, w / 2), size = androidx.compose.ui.geometry.Size(this.size.width - w, this.size.height - w))
    }
}

/** The agent's command in the transcript: what ran, where, and Open (board 16). */
@Composable
fun TerminalRunRow(run: Item.Terminal) {
    val open = LocalOpenTerminal.current
    Row(
        Modifier.fillMaxWidth().heightIn(min = 24.dp).clickable(remember { MutableInteractionSource() }, null, enabled = open != null) { open?.invoke(run.terminalId) }
            .semantics(mergeDescendants = true) {},
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        when {
            !run.ended -> RunningRing(13.dp)
            run.stopped -> Icon(Icons.Outlined.StopCircle, null, Modifier.size(14.dp), tint = Wain.secondary)
            run.failed != null || (run.exitCode ?: 0) != 0 -> Icon(Icons.Filled.Error, null, Modifier.size(14.dp), tint = Wain.destructive)
            else -> Icon(Icons.Outlined.CheckCircle, null, Modifier.size(14.dp), tint = Wain.secondary)
        }
        Text(if (!run.ended) "Running" else if (run.stopped) "Stopped" else if (run.failed != null) "Never ran" else "Ran", style = Wain.Font.footnote.copy(color = Wain.secondary))
        Text(run.command, Modifier.weight(1f, fill = false), style = Wain.Font.code, maxLines = 1, overflow = TextOverflow.MiddleEllipsis)
        val exit = run.failed?.let { " · $it" } ?: run.exitCode?.takeIf { it != 0 }?.let { " · exit $it" }.orEmpty()
        Text("in ${run.terminal}$exit${if (open != null) " ·" else ""}", style = Wain.Font.footnote.copy(color = Wain.secondary), maxLines = 1)
        if (open != null) Text("Open", style = Wain.Font.footnoteStrong)
    }
}

// The terminal, full screen (boards 17 to 24)

private enum class Link { Up, Reconnecting, Offline }

/** Over the transcript, as a subagent's chat is; back closes it. */
@Composable
fun TerminalScreen(key: SessionKey, id: String, switchTo: (String) -> Unit, close: () -> Unit) {
    val store = LocalStore.current
    val terms = store.terminals
    val context = LocalContext.current
    val view = LocalView.current
    val density = LocalDensity.current
    val scope = rememberCoroutineScope()
    val info = terms.info(key.server, id)
    val agent = store.agentName(key)
    // A Cloud task's sign-in (#257): the agent's own login, which no chat may take a line of.
    val signIn = if (info?.isPrivate == true) store.cloud.starts[key.id] else null
    // Offline once the store counts the server lost, as the iPhone does; backing off is still reconnecting.
    val link = when (store.serverState[key.server]) {
        ConnState.Connected -> Link.Up
        is ConnState.Failed, null -> Link.Offline
        else -> if (key.server in store.lost) Link.Offline else Link.Reconnecting
    }
    // A background run is read-only bar its password prompt (#425).
    val live = link == Link.Up && info?.isEnded == false && !(info?.background == true && info?.needsYou != true)
    val driving = info?.let { drivesHere(it, terms) } ?: true
    val landscape = LocalConfiguration.current.orientation == Configuration.ORIENTATION_LANDSCAPE
    val own = if (terms.fontSize == 0f) TerminalState.BASE_SIZE else terms.fontSize

    var keyboard by remember(id) { mutableStateOf(false) }
    var imeUp by remember { mutableStateOf(false) }
    var ctrl by remember { mutableStateOf(false) }
    var alt by remember { mutableStateOf(false) }
    var switching by remember { mutableStateOf(false) }
    var servers by remember { mutableStateOf<Int?>(null) }
    var pasting by remember { mutableStateOf<String?>(null) }
    var stopError by remember { mutableStateOf<String?>(null) }
    var size by remember { mutableStateOf(IntSize.Zero) }
    var reading by remember { mutableStateOf<String?>(null) }
    val usage = remember(id) { Usage() }
    @Suppress("DEPRECATION") val system = LocalClipboardManager.current
    val clipboard = remember(system) { HeldClipboard(system) }
    var selection by remember(id) { mutableStateOf<SelectionController?>(null) }
    val selecting = selection?.isSelectionActive == true
    val talkBack = rememberTalkBack()

    BackHandler(onBack = close)
    // Back lets go of a selection first, as a contextual bar does.
    BackHandler(enabled = selecting) { selection?.clearSelection() }
    LaunchedEffect(info == null) { if (info == null) close() }

    val drivingNow by rememberUpdatedState(driving)
    val liveNow by rememberUpdatedState(live)
    val replay = remember(id) { Replay() }
    val emulator = remember(id) {
        TerminalEmulatorFactory.create(
            initialRows = info?.rows ?: 24, initialCols = info?.cols ?: 80,
            defaultForeground = Wain.text, defaultBackground = Wain.page,
            onKeyboardInput = { bytes ->
                // An answer to the program, not a key: only the driver's goes, and never one to a replayed question.
                if (isTerminalReply(bytes)) { if (drivingNow && !replay.on && liveNow) store.terminalInput(key.server, id, bytes) }
                else if (liveNow && store.terminalInput(key.server, id, bytes)) usage.typed = true
            },
            onClipboardCopy = { text ->
                (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText("Terminal", text))
            },
            autoDetectUrls = true,
        )
    }
    val dark = Wain.dark
    val page = Wain.page
    val ink = Wain.text
    val still = android.provider.Settings.Global.getFloat(context.contentResolver, android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
    // DECSCUSR, fed to the emulator alone: 1/2 block, 3/4 underline, 5/6 bar, odd ones blinking.
    val shape = when (terms.cursor) { "bar" -> 5; "underline" -> 3; else -> 1 } + if (terms.blink && !still) 0 else 1
    fun paint() {
        emulator.setAnsiPalette(if (dark) TerminalTheme.dark else TerminalTheme.light)
        emulator.setDefaultColors(ink.toArgb(), page.toArgb())
        emulator.writeInput("\u001b[$shape q".toByteArray())
    }
    LaunchedEffect(emulator, dark, shape) { paint() }
    DisposableEffect(emulator) { onDispose { emulator.close() } }

    val modifiers = remember(id) {
        object : ModifierManager {
            override fun isCtrlActive() = ctrl
            override fun isAltActive() = alt
            override fun isShiftActive() = false
            override fun clearTransients() { ctrl = false; alt = false }
        }
    }

    // Attach once laid out, at this phone's size; detach on leaving. A reconnect attaches again from the store.
    val natural = if (size == IntSize.Zero) null else grid(size, with(density) { own.sp.toPx() })
    var attached by remember(id) { mutableStateOf(false) }
    DisposableEffect(id, natural != null) {
        val feed = object : TerminalFeed {
            override fun reset() { replay.start(); emulator.writeInput("\u001bc\u001b[3J".toByteArray()); paint() }
            override fun feed(bytes: ByteArray) { emulator.writeInput(bytes); replay.settle() }
            override fun mark(mark: TerminalMark) {}
            override fun removed() {}
        }
        if (natural != null) scope.launch {
            // A background run attaches hidden (#425): looking and answering
            // its password prompt never promote it; Take over does.
            runCatching { store.attachTerminal(key.server, id, feed, natural.first, natural.second, show = info?.background != true) }
            attached = true
        }
        onDispose { store.detachTerminal(key.server, id, feed) }
    }
    // The server keeps this phone's size for when it drives, and applies it only while it does.
    // A background view sends none (#425): looking resizes nothing.
    LaunchedEffect(attached, natural, info?.background) {
        if (attached && natural != null && info?.background != true) store.resizeTerminal(key.server, id, natural.first, natural.second)
    }

    LaunchedEffect(Unit) { Analytics.terminalOpened() }
    DisposableEffect(id) { onDispose { Analytics.terminalUsed(usage.typed, usage.keys.toMap(), usage.reconnects) } }
    var lastLink by remember { mutableStateOf(link) }
    LaunchedEffect(link) { if (lastLink != Link.Up && link == Link.Up) usage.reconnects++; lastLink = link }

    // What TalkBack hears without asking: the agent's commands and a command finishing (board 25).
    var lastInfo by remember(id) { mutableStateOf(info) }
    LaunchedEffect(info) {
        val old = lastInfo
        lastInfo = info
        val new = info ?: return@LaunchedEffect
        val a11y = context.getSystemService(Context.ACCESSIBILITY_SERVICE) as AccessibilityManager
        if (!a11y.isTouchExplorationEnabled) return@LaunchedEffect
        val c = new.agent?.command
        val said = when {
            c != null && c != old?.agent?.command -> if (new.agent?.state == "typing") "$agent typed $c" else "$agent ran $c"
            old?.command != null && new.command == null -> new.lastExit?.let { "${old.command.text} finished, exit code $it" } ?: "${old.command.text} finished"
            new.waiting == "password" && old?.waiting != "password" -> "Password prompt. Typing is hidden."
            else -> null
        }
        said?.let { @Suppress("DEPRECATION") view.announceForAccessibility(it) }
    }

    fun paste(text: String) {
        if (text.isEmpty() || !liveNow) return
        if (pasteNeedsAsk(text)) pasting = text else emulator.pasteText(text)
    }
    fun clip(): String = (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).primaryClip
        ?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(context)?.toString().orEmpty()

    // Add to chat (board 20): the lines go under the task's draft as a quote, and the chat comes back to type in.
    fun addToChat() {
        val text = selection?.let { s -> clipboard.holding { s.copySelection() } }.orEmpty()
        if (text.isBlank()) return
        store.drafts[key] = addingQuote(store.drafts[key], info?.title ?: "Terminal", text)
        ComposerFocus.key = key
        close()
    }
    // Read as text (board 25): the whole scrollback as plain lines, taken through termlib's own Select all.
    fun readAsText() {
        val s = selection ?: return
        // copySelection() leaves an empty selection standing, so it is let go here.
        reading = clipboard.holding { s.selectAll(); s.copySelection().also { s.clearSelection() } }.trimEnd()
    }

    // A localhost link is the session's machine, not the phone: Local servers on that port (board 21).
    fun openLink(link: String) {
        val uri = runCatching { Uri.parse(link) }.getOrNull() ?: return
        when {
            uri.host in setOf("localhost", "127.0.0.1", "0.0.0.0", "[::1]", "::1") -> servers = if (uri.port > 0) uri.port else 80
            uri.scheme in setOf("http", "https") -> runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, uri)) }
        }
    }

    fun press(k: ExtraKey) {
        usage.keys[k.id] = (usage.keys[k.id] ?: 0) + 1
        view.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
        val mods = (if (alt) 2 else 0) or (if (ctrl) 4 else 0)
        when (k) {
            ExtraKey.Ctrl -> { ctrl = !ctrl; return }
            ExtraKey.Alt -> { alt = !alt; return }
            ExtraKey.Paste -> { paste(clip()); return }
            ExtraKey.Esc -> emulator.dispatchKey(mods, VTermKey.ESCAPE)
            ExtraKey.Tab -> emulator.dispatchKey(mods, VTermKey.TAB)
            ExtraKey.ShiftTab -> emulator.dispatchKey(mods or 1, VTermKey.TAB)
            ExtraKey.Left -> emulator.dispatchKey(mods, VTermKey.LEFT)
            ExtraKey.Up -> emulator.dispatchKey(mods, VTermKey.UP)
            ExtraKey.Down -> emulator.dispatchKey(mods, VTermKey.DOWN)
            ExtraKey.Right -> emulator.dispatchKey(mods, VTermKey.RIGHT)
            else -> k.char?.let { emulator.dispatchCharacter(mods, it) }
        }
        ctrl = false
        alt = false
    }

    fun stop(t: TerminalInfo) {
        Analytics.terminalStopped()
        scope.launch {
            try { store.stopTerminal(key.server, t.id); stopError = null } catch (e: Exception) { stopError = sentence(e.message ?: "Couldn't stop it") }
        }
    }

    fun takeover(t: TerminalInfo) {
        scope.launch {
            try { store.takeoverTerminal(key.server, t.id); stopError = null } catch (e: Exception) { stopError = sentence(e.message ?: "Couldn't take it over") }
        }
    }

    Column(Modifier.fillMaxSize().background(Wain.page).statusBarsPadding().navigationBarsPadding().imePadding()) {
        // Off the terminal's own flag: a private one outlives its start, which lives in memory alone.
        if (selecting && info?.isPrivate != true) SelectionBar(::addToChat) { selection?.clearSelection() }
        else TopBar(key, info, signIn, landscape, link, keyboard, close, { keyboard = !keyboard }, { switching = true }, if (talkBack) ::readAsText else null)
        if (link != Link.Up) LinkBanner(store.name(key.server), link) { store.retry(key.server) }
        Box(
            Modifier.weight(1f).fillMaxWidth()
                // termlib's own pinch is a preview that springs back; the size it ends on is kept here.
                .pointerInput(own) {
                    awaitEachGesture {
                        awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                        var scale = 1f
                        var pinched = false
                        do {
                            val e = awaitPointerEvent(PointerEventPass.Initial)
                            if (e.changes.count { it.pressed } > 1) { pinched = true; scale *= e.calculateZoom() }
                        } while (e.changes.any { it.pressed })
                        if (pinched && abs(scale - 1f) > 0.05f)
                            terms.saveFont((own * scale).roundToInt().toFloat().coerceIn(TerminalState.RANGE))
                    }
                }
                .padding(start = 14.dp, end = 10.dp, top = 8.dp),
        ) {
            CompositionLocalProvider(LocalClipboardManager provides clipboard) { Terminal(
                terminalEmulator = emulator,
                modifier = Modifier.fillMaxSize().onSizeChanged { size = it }.alpha(if (link == Link.Up) 1f else 0.45f),
                typeface = Typeface.MONOSPACE,
                initialFontSize = own.sp,
                minFontSize = TerminalState.RANGE.start.sp,
                // Another device's size is fitted no larger than this phone's own text (decision 2).
                maxFontSize = if (driving) TerminalState.RANGE.endInclusive.sp else own.sp,
                backgroundColor = Wain.page,
                foregroundColor = Wain.text,
                selectionBackgroundColor = TerminalTheme.selection,
                keyboardEnabled = live,
                showSoftKeyboard = keyboard,
                onTerminalTap = { if (live) keyboard = true },
                onImeVisibilityChanged = { up -> imeUp = up; if (!up) keyboard = false },
                forcedSize = if (driving || info == null) null else info.rows to info.cols,
                modifierManager = modifiers,
                onSelectionControllerAvailable = { selection = it },
                onHyperlinkClick = ::openLink,
                onPasteRequest = { paste(clip()) },
            ) }
        }
        if (imeUp && live) {
            if (info != null && (info.agent != null || info.needsYou)) AgentStrip(info, agent, if (info.background) ({ takeover(info) }) else null) { stop(info) }
            KeyRow(ExtraKey.parse(terms.keys), ctrl, alt, ::press)
        } else if (signIn != null) {
            // A failed login's terminal stays to be read, with nothing left to paste into.
            if (signIn.signIn == CloudStart.SignIn.SigningIn) SignInBar(signIn, link, keyboard, { keyboard = !keyboard }) { paste(clip()) }
        } else if (info != null) {
            BottomBar(info, agent, link, store.name(key.server), landscape, keyboard, stopError, { keyboard = !keyboard }, if (info.background) ({ takeover(info) }) else null) { stop(info) }
        }
    }

    if (switching) TerminalListSheet(key, id, pick = { switching = false; if (it != id) { switchTo(it); Analytics.terminalOpened() } }) { switching = false }
    servers?.let { port -> LocalServersSheet(key, focus = port) { servers = null } }
    reading?.let { text -> ReadAsText(info?.title ?: "Terminal", text) { reading = null } }
    pasting?.let { text ->
        val lines = text.trim('\n').split("\n").size
        val into = info?.title ?: "the terminal"
        AlertDialog(
            onDismissRequest = { pasting = null },
            containerColor = Wain.card,
            title = { Text("Paste ${if (lines > 1) "$lines lines" else "${text.length} characters"} into $into?", style = Wain.Font.headline) },
            text = { Text("Lines run as you paste them, the way they would typed.", style = Wain.Font.subhead.copy(color = Wain.secondary)) },
            confirmButton = { TextButton({ emulator.pasteText(text); pasting = null }) { Text("Paste", style = Wain.Font.pill) } },
            dismissButton = { TextButton({ pasting = null }) { Text("Cancel", style = Wain.Font.pill.copy(color = Wain.secondary)) } },
        )
    }
}

/**
 * From an attach's reset until termlib has answered what its replay asked: termlib posts each answer
 * to the main looper, so the end is posted behind the last of them.
 */
private class Replay {
    var on = false
        private set
    private val handler = Handler(Looper.getMainLooper())
    private val done = Runnable { on = false }
    fun start() { on = true; settle() }
    fun settle() { if (on) { handler.removeCallbacks(done); handler.post(done) } }
}

/**
 * Compose's clipboard as termlib sees it: termlib copies a selection through it, so Add to chat and
 * Read as text take that text while held, and the reader's clipboard is left as it was.
 */
@Suppress("DEPRECATION")
private class HeldClipboard(private val system: ComposeClipboard) : ComposeClipboard by system {
    private var held = false
    override fun setText(annotatedString: AnnotatedString) { if (!held) system.setText(annotatedString) }
    fun <T> holding(take: () -> T): T { held = true; try { return take() } finally { held = false } }
}

/** TalkBack is on: Read as text shows for it, as the screen-reader lines of board 25 ask. */
@Composable
private fun rememberTalkBack(): Boolean {
    val a11y = LocalContext.current.getSystemService(Context.ACCESSIBILITY_SERVICE) as AccessibilityManager
    var on by remember { mutableStateOf(a11y.isTouchExplorationEnabled) }
    DisposableEffect(a11y) {
        val listener = AccessibilityManager.TouchExplorationStateChangeListener { on = it }
        a11y.addTouchExplorationStateChangeListener(listener)
        onDispose { a11y.removeTouchExplorationStateChangeListener(listener) }
    }
    return on
}

/** What a terminal's visit counts for `terminal_used`: never what was typed or shown. */
private class Usage {
    var typed = false
    val keys = mutableMapOf<String, Int>()
    var reconnects = 0
}

@Composable
private fun TopBar(
    key: SessionKey, info: TerminalInfo?, signIn: CloudStart?, landscape: Boolean, link: Link, keyboard: Boolean,
    close: () -> Unit, toggleKeyboard: () -> Unit, list: () -> Unit, readAsText: (() -> Unit)?,
) {
    val store = LocalStore.current
    val own = ownTerminals(store.terminals.list(key))
    val count = own.size
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = if (landscape) 4.dp else 6.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Chrome("Close terminal", onClick = close) { Icon(Icons.Filled.Close, null, Modifier.size(20.dp), tint = Wain.text) }
        Column(Modifier.weight(1f), horizontalAlignment = Alignment.CenterHorizontally) {
            Row(Modifier.semantics(mergeDescendants = true) {
                heading()
                // TalkBack reads a background run's screen title whole (#425).
                if (info?.background == true) contentDescription = "${info.title}, background terminal on ${store.name(key.server)}"
            }, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Icon(Icons.Outlined.Terminal, null, Modifier.size(16.dp), tint = if (info?.needsYou == true) Wain.mark else Wain.secondary)
                Text(signIn?.let { CloudText.program(it.harness) } ?: info?.title ?: "Terminal", style = Wain.Font.headline, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            if (!landscape) Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                if (signIn != null) Icon(Icons.Outlined.Cloud, null, Modifier.size(12.dp), tint = Wain.secondary)
                Text(
                    signIn?.let { "${it.title.ifEmpty { "Untitled" }} · Cloud" }
                        ?: if (info?.background == true) "Background terminal · ${store.name(key.server)}" else store.terminalPlace(key),
                    style = Wain.Font.footnote.copy(fontSize = 12.sp, color = Wain.secondary), maxLines = 1, overflow = TextOverflow.StartEllipsis)
            }
        }
        if (landscape) Chrome(if (keyboard) "Hide keyboard" else "Show keyboard", enabled = link == Link.Up && info?.isEnded == false && !(info?.background == true && info?.needsYou != true), onClick = toggleKeyboard) {
            Icon(if (keyboard) Icons.Outlined.KeyboardHide else Icons.Outlined.Keyboard, null, Modifier.size(20.dp), tint = Wain.text)
        }
        readAsText?.let { Chrome("Read as text", onClick = it) { Icon(Icons.AutoMirrored.Outlined.Article, null, Modifier.size(20.dp), tint = Wain.text) } }
        // Count-free when only background runs exist (#425).
        if (own.isEmpty()) Chrome("Terminals", onClick = list) { Icon(Icons.Outlined.Terminal, null, Modifier.size(20.dp), tint = Wain.text) }
        else Chrome("Terminals, $count open", onClick = list) { Text("$count", style = Wain.Font.pill) }
    }
    Box(Modifier.fillMaxWidth().height(0.5.dp).background(Wain.hairline))
}

/**
 * In the top bar's place while text is selected (board 20), as Android's contextual bars are:
 * termlib's own buttons by the selection copy it, this one adds it to the chat.
 */
@Composable
private fun SelectionBar(addToChat: () -> Unit, clear: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Chrome("Clear selection", onClick = clear) { Icon(Icons.Filled.Close, null, Modifier.size(20.dp), tint = Wain.text) }
        Text("Text selected", Modifier.weight(1f), style = Wain.Font.headline, maxLines = 1, overflow = TextOverflow.Ellipsis)
        Box(
            Modifier.heightIn(min = 48.dp).clip(CircleShape).background(Wain.primary).clickable(onClick = addToChat).padding(horizontal = 18.dp),
            Alignment.Center,
        ) { Text("Add to chat", style = Wain.Font.pill.copy(color = Wain.onPrimary)) }
    }
    Box(Modifier.fillMaxWidth().height(0.5.dp).background(Wain.hairline))
}

/** The scrollback as plain lines TalkBack moves through one at a time; blank lines are skipped. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ReadAsText(title: String, text: String, dismiss: () -> Unit) {
    val lines = remember(text) { text.split("\n") }
    ModalBottomSheet(dismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Wain.card) {
        Row(Modifier.fillMaxWidth().padding(start = 20.dp, end = 8.dp, bottom = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(title, Modifier.weight(1f).semantics { heading() }, style = Wain.Font.headline, maxLines = 1, overflow = TextOverflow.Ellipsis)
            TextButton(dismiss) { Text("Done", style = Wain.Font.pill) }
        }
        SelectionContainer {
            LazyColumn(Modifier.fillMaxWidth(), contentPadding = PaddingValues(start = 20.dp, end = 20.dp, bottom = 24.dp)) {
                items(lines.size) { i ->
                    val line = lines[i]
                    Text(line, if (line.isBlank()) Modifier.height(16.dp).clearAndSetSemantics {} else Modifier, style = Wain.Font.code)
                }
            }
        }
    }
}

/** The bars' round 48dp chrome: close, the keyboard, the count. */
@Composable
private fun Chrome(label: String, enabled: Boolean = true, onClick: () -> Unit, content: @Composable () -> Unit) {
    Box(
        Modifier.size(48.dp).clip(CircleShape).background(Wain.card).border(0.5.dp, Wain.hairline, CircleShape)
            .clickable(enabled = enabled, onClick = onClick).semantics { contentDescription = label },
        Alignment.Center,
    ) { content() }
}

@Composable
private fun LinkBanner(name: String, link: Link, retry: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().background(Wain.card).padding(horizontal = 16.dp, vertical = 10.dp).semantics(mergeDescendants = true) {},
        verticalAlignment = if (link == Link.Offline) Alignment.CenterVertically else Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (link == Link.Offline) {
            Icon(Icons.Outlined.WifiOff, null, Modifier.size(18.dp), tint = Wain.secondary)
            Text("$name is offline", Modifier.weight(1f), style = Wain.Font.pill)
            Text("Try again", Modifier.clip(CircleShape).background(Wain.primary).clickable(onClick = retry).padding(horizontal = 16.dp, vertical = 8.dp),
                style = Wain.Font.pill.copy(color = Wain.onPrimary))
        } else {
            CircularProgressIndicator(Modifier.padding(top = 2.dp).size(16.dp), color = Wain.secondary, strokeWidth = 2.dp)
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text("Reconnecting to $name…", style = Wain.Font.pill)
                Text("Your typing is paused. The terminal keeps running on $name.", style = Wain.Font.footnote.copy(color = Wain.secondary))
            }
        }
    }
}

/** Under the terminal with the keyboard down (boards 17, 20, 21, 23, 24). */
@Composable
private fun BottomBar(
    t: TerminalInfo, agent: String, link: Link, server: String, landscape: Boolean, keyboard: Boolean, stopError: String?,
    toggleKeyboard: () -> Unit, takeover: (() -> Unit)?, stop: () -> Unit,
) {
    val s = t.status(agent)
    Box(Modifier.fillMaxWidth().height(0.5.dp).background(Wain.hairline))
    Column(Modifier.fillMaxWidth().padding(start = 16.dp, end = 12.dp, top = 10.dp, bottom = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (t.needsYou) Row(
            Modifier.semantics(mergeDescendants = true) { if (t.background) liveRegion = LiveRegionMode.Polite },
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Box(Modifier.size(7.dp).clip(CircleShape).background(Wain.mark))
            if (t.background) {
                // The board's bar for a background run (#425), a polite live region.
                Text(if (t.waiting == "password") "Needs your password" else "Needs your input", style = Wain.Font.footnoteStrong.copy(color = Wain.text))
                Text(if (t.waiting == "password") "Type it, then tap Enter" else "Type it below.", style = Wain.Font.footnote.copy(color = Wain.secondary))
            } else {
                Text("Needs you", style = Wain.Font.footnoteStrong.copy(color = Wain.mark))
                Text(if (t.waiting == "password") "It asks for your password." else "It is waiting for your input.", style = Wain.Font.footnote.copy(color = Wain.secondary))
            }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Box(Modifier.width(18.dp), Alignment.Center) { StatusIcon(s, link) }
            Column(Modifier.weight(1f).semantics(mergeDescendants = true) {}) {
                Text(if (link == Link.Offline) "Can't reach $server" else s.title, style = Wain.Font.pill, maxLines = 2, overflow = TextOverflow.Ellipsis)
                s.detail?.let { Text(it, style = Wain.Font.code.copy(color = Wain.secondary), maxLines = 1, overflow = TextOverflow.Ellipsis) }
            }
            if (!landscape) Chrome(if (keyboard) "Hide keyboard" else "Show keyboard", enabled = link == Link.Up && !t.isEnded && !(t.background && !t.needsYou), onClick = toggleKeyboard) {
                Icon(Icons.Outlined.Keyboard, null, Modifier.size(20.dp), tint = if (link == Link.Up && !t.isEnded && !(t.background && !t.needsYou)) Wain.text else Wain.tertiary)
            }
            takeover?.let { take ->
                Row(
                    Modifier.heightIn(min = 48.dp).clip(RoundedCornerShape(Wain.Radius.lg)).background(Wain.primary)
                        .clickable(enabled = link == Link.Up && !t.isEnded, onClick = take)
                        .semantics { contentDescription = "Take over"; stateDescription = "Moves this run to your terminals" }
                        .padding(horizontal = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) { Text("Take over", style = Wain.Font.pill.copy(color = Wain.onPrimary)) }
            }
            if (t.command != null && link == Link.Up && !t.isEnded) StopButton(t, 48.dp, stop)
        }
        stopError?.let { Text(it, style = Wain.Font.footnote.copy(color = Wain.destructive)) }
    }
}

/** A sign-in's bar (#257, board 4): finish in the browser, then paste Claude's code here. */
@Composable
private fun SignInBar(start: CloudStart, link: Link, keyboard: Boolean, toggleKeyboard: () -> Unit, paste: () -> Unit) {
    val up = link == Link.Up
    val big = LocalDensity.current.fontScale >= 1.6f
    val name = CloudText.signInName(start.harness) ?: Picks.agentLabels[start.harness] ?: start.harness
    val label: @Composable () -> Unit = {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Icon(Icons.AutoMirrored.Outlined.Login, null, Modifier.size(16.dp), tint = Wain.secondary)
            Column(Modifier.semantics(mergeDescendants = true) {}) {
                Text("Signing in to $name", style = Wain.Font.pill)
                Text("Finish in your browser", style = Wain.Font.footnote.copy(fontSize = 12.sp, color = Wain.secondary))
            }
        }
    }
    val buttons: @Composable () -> Unit = {
        Box(
            Modifier.size(48.dp).clip(CircleShape).background(Wain.card).clickable(enabled = up, onClick = toggleKeyboard)
                .semantics { contentDescription = if (keyboard) "Hide keyboard" else "Show keyboard" },
            Alignment.Center,
        ) { Icon(Icons.Outlined.Keyboard, null, Modifier.size(20.dp), tint = if (up) Wain.text else Wain.tertiary) }
        Row(
            Modifier.heightIn(min = 48.dp).clip(RoundedCornerShape(Wain.Radius.lg)).background(Wain.text).clickable(enabled = up, onClick = paste)
                .padding(horizontal = 16.dp),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(Icons.Outlined.ContentPaste, null, Modifier.size(16.dp), tint = Wain.page)
            Text("Paste", style = Wain.Font.pill.copy(color = Wain.page))
        }
    }
    Box(Modifier.fillMaxWidth().height(0.5.dp).background(Wain.hairline))
    val pad = Modifier.fillMaxWidth().padding(start = 16.dp, end = 12.dp, top = 10.dp, bottom = 8.dp)
    if (big) Column(pad, verticalArrangement = Arrangement.spacedBy(10.dp)) {
        label()
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.End), modifier = Modifier.fillMaxWidth()) { buttons() }
    } else Row(pad, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        Box(Modifier.weight(1f)) { label() }
        buttons()
    }
}

@Composable
private fun StatusIcon(s: TerminalStatus, link: Link) {
    if (link == Link.Offline) return Icon(Icons.Outlined.WifiOff, null, Modifier.size(18.dp), tint = Wain.secondary)
    when (s.kind) {
        TerminalStatus.Kind.Agent -> AgentStar(16.dp, Wain.secondary)
        TerminalStatus.Kind.Running -> RunningRing(16.dp)
        TerminalStatus.Kind.Failed -> Icon(Icons.Filled.Error, null, Modifier.size(18.dp), tint = Wain.destructive)
        TerminalStatus.Kind.Ended -> Icon(Icons.Outlined.StopCircle, null, Modifier.size(18.dp), tint = Wain.secondary)
        TerminalStatus.Kind.Idle -> Icon(Icons.Outlined.Terminal, null, Modifier.size(18.dp), tint = Wain.secondary)
    }
}

/** Stop sends Ctrl-C; once one is pending it reads Kill, which ends what the command was made of. */
@Composable
private fun StopButton(t: TerminalInfo, height: Dp, stop: () -> Unit) {
    Row(
        Modifier.height(height).clip(RoundedCornerShape(Wain.Radius.lg)).background(Wain.primary).clickable(onClick = stop)
            .padding(horizontal = if (height > 40.dp) 16.dp else 14.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp),
    ) {
        Box(Modifier.size(10.dp).clip(RoundedCornerShape(2.dp)).background(Wain.onPrimary))
        Text(if (t.stopPending) "Kill" else "Stop", style = Wain.Font.pill.copy(color = Wain.onPrimary))
    }
}

/** Above the key row while typing (board 19): who runs what, and Stop. */
@Composable
private fun AgentStrip(t: TerminalInfo, agent: String, takeover: (() -> Unit)?, stop: () -> Unit) {
    val s = t.status(agent)
    Box(Modifier.fillMaxWidth().height(0.5.dp).background(Wain.hairline))
    Row(Modifier.fillMaxWidth().background(Wain.page).padding(start = 16.dp, end = 8.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        AgentStar(14.dp, Wain.secondary)
        Column(Modifier.weight(1f).semantics(mergeDescendants = true) {}) {
            Text(s.title, style = Wain.Font.footnoteStrong, maxLines = 2, overflow = TextOverflow.Ellipsis)
            s.detail?.let { Text(it, style = Wain.Font.code.copy(color = Wain.secondary), maxLines = 1, overflow = TextOverflow.Ellipsis) }
        }
        takeover?.let { take ->
            Row(
                Modifier.heightIn(min = 40.dp).clip(RoundedCornerShape(Wain.Radius.lg)).background(Wain.primary)
                    .clickable(onClick = take)
                    .semantics { contentDescription = "Take over"; stateDescription = "Moves this run to your terminals" }
                    .padding(horizontal = 14.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) { Text("Take over", style = Wain.Font.pill.copy(color = Wain.onPrimary)) }
        }
        if (t.command != null) StopButton(t, 40.dp, stop)
    }
}

/**
 * The keys a phone keyboard lacks, one row that scrolls sideways (F1): the first ten share the
 * width, the rest wait past the edge. Past the largest standard font size it is two rows of five
 * (board 25). Held ctrl and alt draw filled until the next key.
 */
@Composable
private fun KeyRow(keys: List<ExtraKey>, ctrl: Boolean, alt: Boolean, press: (ExtraKey) -> Unit) {
    val scale = LocalDensity.current.fontScale
    val big = scale > 1.3f
    val height = if (big) (34.dp * scale).coerceIn(48.dp, 64.dp) else maxOf(40.dp, 34.dp * scale)
    BoxWithConstraints(Modifier.fillMaxWidth().background(TerminalTheme.row)) {
        val gap = 6.dp
        val perRow = if (big) 5 else 10
        val width = maxOf((maxWidth - 12.dp - gap * (perRow - 1)) / perRow, 40.dp * scale.coerceAtMost(1.6f))
        @Composable fun key(k: ExtraKey) = Key(k, (k == ExtraKey.Ctrl && ctrl) || (k == ExtraKey.Alt && alt), width, height) { press(k) }
        Row(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 6.dp, vertical = 6.dp), horizontalArrangement = Arrangement.spacedBy(gap)) {
            if (!big) for (k in keys) key(k)
            else for (block in keys.chunked(10)) Column(verticalArrangement = Arrangement.spacedBy(gap)) {
                for (row in block.chunked(5)) Row(horizontalArrangement = Arrangement.spacedBy(gap)) { for (k in row) key(k) }
            }
        }
    }
}

@Composable
private fun Key(k: ExtraKey, held: Boolean, width: Dp, height: Dp, press: () -> Unit) {
    val source = remember { MutableInteractionSource() }
    val pressed by source.collectIsPressedAsState()
    val now by rememberUpdatedState(press)
    // Arrows repeat while held, as a keyboard's do: after 400ms, then every 60ms.
    if (k.repeats && pressed) LaunchedEffect(Unit) {
        delay(400)
        while (true) { now(); delay(60) }
    }
    val wordy = k.label.length > 1 && k.label.all { it.code < 128 }
    Box(
        Modifier.size(width, height).shadow(0.5.dp, RoundedCornerShape(Wain.Radius.sm)).clip(RoundedCornerShape(Wain.Radius.sm))
            .background(if (held) Wain.text else if (pressed) TerminalTheme.key.copy(alpha = 0.6f) else TerminalTheme.key)
            .clickable(source, null, onClick = press)
            .semantics { contentDescription = k.spoken; if (held) stateDescription = "held" },
        Alignment.Center,
    ) {
        Text(k.label, style = Wain.Font.body.copy(fontSize = if (wordy) 13.sp else 16.sp, fontFamily = FontFamily.Monospace,
            color = if (held) Wain.page else Wain.text, fontWeight = if (wordy) FontWeight.Medium else FontWeight.Normal), maxLines = 1)
    }
}
