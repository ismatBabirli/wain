package com.wainhq.wain.ui

import android.database.ContentObserver
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.snap
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowRight
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.material3.ripple
import androidx.compose.material3.IconButton
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.hideFromAccessibility
import androidx.compose.ui.unit.sp
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.key
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.unit.dp
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.store.botChat
import com.wainhq.wain.store.botSpaceNames
import com.wainhq.wain.store.botSpacesBlocked
import com.wainhq.wain.store.moveBot
import com.wainhq.wain.store.offline
import com.wainhq.wain.store.shownBots
import com.wainhq.wain.wire.Bot
import kotlinx.coroutines.launch

/** The flat bot roster in the selected space. */
@Composable
fun BotsTab(list: LazyListState, nav: TabNav, sheets: TabSheets, machineButton: Boolean) {
    val store = LocalStore.current
    val connected = store.shown.any { store.serverState[it.id] == ConnState.Connected }
    val spaces = store.botSpaceNames
    val space = store.botSpace.takeIf { it in spaces }
    val bots = store.shownBots.filter { (_, bot) -> bot.isInSpace(space) }
    val motion = botStripMotionEnabled()
    var menuFor by remember { mutableStateOf<String?>(null) }
    var editing by remember { mutableStateOf<Pair<String, Bot>?>(null) }
    var deleting by remember { mutableStateOf<Pair<String, Bot>?>(null) }
    editing?.let { BotSheet(editing = it, close = { editing = null }) }
    deleting?.let { (server, bot) -> DeleteBotConfirm(server, bot) { deleting = null } }
    Column(Modifier.fillMaxSize()) {
        // New bot is the floating button TabsScreen draws over this list (#202).
        TabBar("Bots", sheets, machineButton) {
            IconButton(
                onClick = {
                    menuFor = null
                    store.toggleBotsCollapsed()
                },
                modifier = Modifier.semantics { stateDescription = if (store.botsCollapsed) "Collapsed" else "Expanded" },
            ) {
                Icon(
                    if (store.botsCollapsed) Icons.Filled.KeyboardArrowRight else Icons.Filled.KeyboardArrowDown,
                    if (store.botsCollapsed) "Expand Bots" else "Collapse Bots",
                )
            }
        }
        if (spaces.isNotEmpty()) BotSpacePicker(spaces, space, "All Spaces", store::showBotSpace)
        if (bots.isEmpty()) {
            val where = store.shown.singleOrNull()?.name?.let { "$it has none yet." } ?: "None of your machines has one yet."
            val title = if (space == null) "No bots yet" else "No bots in this space"
            val message = if (space == null) "A bot is one chat that hands work to tasks and tells you when they're done. $where"
            else "Choose All Spaces to see every bot."
            EmptyScreen({ BotArt() }, title, message) {
                if (connected) LightButton("New bot", leading = { Glyph24(18.dp) { plusGlyph(Wain.onPrimary) } }, onClick = sheets.newBot)
            }
            return
        }
        AnimatedContent(
            targetState = store.botsCollapsed,
            modifier = Modifier.fillMaxSize(),
            transitionSpec = {
                val duration = if (targetState) 120 else 140
                val fade = if (motion) tween<Float>(duration) else snap()
                (fadeIn(fade) togetherWith fadeOut(fade)).using(null)
            },
            label = "Bots roster",
        ) { collapsed ->
            val active = collapsed == store.botsCollapsed
            val layer = if (active) Modifier else Modifier.clearAndSetSemantics { hideFromAccessibility() }
            if (collapsed) {
                Box(layer.fillMaxSize()) {
                    BotIconStrip(bots, active, motion) { server, bot -> store.openBot(nav, server, bot) }
                }
            } else {
                LazyColumn(
                    layer.fillMaxSize(), state = list, userScrollEnabled = active,
                    contentPadding = PaddingValues(top = 4.dp, bottom = 96.dp),
                ) {
                    items(bots, key = { (server, bot) -> "$server/${bot.id}" }) { (server, bot) ->
                        val id = "$server/${bot.id}"
                        val actions = if (!active || store.botSpacesBlocked(server) != null) emptyList()
                        else spaceActions(spaces, bot) { store.moveBot(server, bot, it) }
                        Box {
                            BotListRow(
                                server, bot, store.botChat(server, bot).lastOrNull(),
                                pressed = menuFor == id, onLongClick = { menuFor = id }, actions = actions, enabled = active, motion = motion,
                            ) { store.openBot(nav, server, bot) }
                            if (active && menuFor == id) BotSpaceMenu(
                                server, bot, spaces, MenuPlace(above = true, inset = 24.dp),
                                edit = { editing = server to bot }, delete = { deleting = server to bot },
                            ) { menuFor = null }
                        }
                    }
                }
            }
        }
    }
}

/** Fits whole touch targets, then passes the same visible entries to the sheet. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun BotIconStrip(bots: List<Pair<String, Bot>>, active: Boolean, motion: Boolean, open: (String, Bot) -> Unit) {
    val store = LocalStore.current
    val density = LocalDensity.current
    val slot = 48.dp * density.fontScale.coerceAtLeast(1f)
    val gap = Wain.Space.s
    var showNames by remember { mutableStateOf(false) }
    var restoreFocus by remember { mutableStateOf(false) }
    val namesFocus = remember { FocusRequester() }
    BoxWithConstraints(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp)) {
        val capacity = with(density) {
            val gapPx = gap.roundToPx()
            (constraints.maxWidth + gapPx) / (slot.roundToPx() + gapPx)
        }
        val shown = bots.map { (server, bot) ->
            Triple(server, bot, botAttention(server, bot, store.botChat(server, bot).lastOrNull(), forStrip = true))
        }.sortedBy { it.third.stripPriority }.take(capacity)
        Column(verticalArrangement = Arrangement.spacedBy(gap)) {
            Row(horizontalArrangement = Arrangement.spacedBy(gap)) {
                for ((server, bot, attention) in shown) {
                    key(server, bot.id) {
                        val tint = remember { Animatable(0f) }
                        val unread = attention.unreadCount
                        var previous by remember { mutableStateOf(unread) }
                        LaunchedEffect(unread, motion, active) {
                            val increased = unread > previous
                            previous = unread
                            if (increased && motion && active) {
                                tint.snapTo(1f)
                                tint.animateTo(0f, tween(160))
                            } else tint.snapTo(0f)
                        }
                        val fill = Wain.mark.copy(alpha = 0.16f)
                        val opacity = if (store.offline(server)) 0.5f else 1f
                        Box(
                            Modifier.size(slot)
                                .workingBar(attention.working, motion, active, opacity)
                                .clip(RoundedCornerShape(Wain.Radius.md))
                                .stripButton(active, motion) { open(server, bot) }
                                .drawBehind { if (motion) drawRect(fill, alpha = tint.value) }
                                .semantics {
                                    contentDescription = bot.name
                                    if (attention.statusText.isNotEmpty()) stateDescription = attention.statusText
                                }
                                .alpha(opacity),
                            contentAlignment = Alignment.Center,
                        ) {
                            Box(Modifier.clearAndSetSemantics {}) { BotAttentionFace(bot, attention) }
                        }
                    }
                }
            }
            if (shown.isNotEmpty()) {
                Box(
                    Modifier.heightIn(min = 44.dp).clip(CircleShape).background(Wain.raised)
                        .focusRequester(namesFocus).stripButton(active, motion) { showNames = true }
                        .padding(horizontal = 10.dp),
                    contentAlignment = Alignment.Center,
                ) { Text("Show names", style = Wain.Font.footnoteStrong.copy(fontSize = 13.sp)) }
                LaunchedEffect(showNames, restoreFocus) {
                    if (!showNames && restoreFocus) {
                        namesFocus.requestFocus()
                        restoreFocus = false
                    }
                }
            }
        }
        if (showNames && active) {
            val dismiss = {
                showNames = false
                restoreFocus = true
            }
            val sheet = rememberModalBottomSheetState(skipPartiallyExpanded = true)
            val scope = rememberCoroutineScope()
            ModalBottomSheet(dismiss, sheetState = sheet, containerColor = Wain.card) {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 16.dp),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("Bot names", Modifier.weight(1f).semantics { heading() },
                        style = Wain.Font.headline.copy(fontSize = 23.sp, lineHeight = 31.sp))
                    TextButton(onClick = {
                        scope.launch {
                            sheet.hide()
                            dismiss()
                        }
                    }) { Text("Close", color = Wain.text) }
                }
                LazyColumn(
                    contentPadding = PaddingValues(horizontal = 16.dp, vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(Wain.Space.m),
                ) {
                    items(shown, key = { (server, bot) -> "$server/${bot.id}" }) { (server, bot, attention) ->
                        val status = attention.statusText
                        Row(
                            Modifier.fillMaxWidth().alpha(if (store.offline(server)) 0.5f else 1f)
                                .clearAndSetSemantics { contentDescription = listOf(bot.name, status).filter { it.isNotEmpty() }.joinToString(", ") },
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(Wain.Space.m),
                        ) {
                            BotAttentionFace(bot, attention)
                            Column(Modifier.weight(1f)) {
                                Text(bot.name, style = Wain.Font.headline)
                                if (status.isNotEmpty()) Text(status, style = Wain.Font.footnote.copy(color = Wain.secondary))
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun Modifier.stripButton(enabled: Boolean, motion: Boolean, onClick: () -> Unit): Modifier {
    val interactions = remember { MutableInteractionSource() }
    val pressed by interactions.collectIsPressedAsState()
    val fill = if (enabled && pressed && !motion) Wain.mark.copy(alpha = 0.16f) else Color.Transparent
    return background(fill)
        .clickable(interactions, if (motion) ripple() else null, enabled = enabled, role = Role.Button, onClick = onClick)
}

/** Draw outside the touch target's clip so the bar clears the avatar at every font scale. */
@Composable
internal fun Modifier.workingBar(working: Boolean, motion: Boolean, active: Boolean, opacity: Float = 1f): Modifier {
    if (!active) return this
    val alpha = remember { Animatable(if (working && !motion) 1f else 0f) }
    val angle = remember { Animatable(0f) }
    LaunchedEffect(working, motion) {
        if (!motion) {
            alpha.snapTo(if (working) 1f else 0f)
            angle.snapTo(0f)
        } else if (working) {
            alpha.animateTo(0.78f, tween(120, easing = CubicBezierEasing(0f, 0f, 0.58f, 1f)))
            val start = angle.value % 360f
            angle.snapTo(start)
            angle.animateTo(start + 360f, infiniteRepeatable(tween(4000, easing = LinearEasing)))
        } else {
            if (alpha.value > 0f) {
                alpha.animateTo(0f, tween(120, easing = CubicBezierEasing(0.42f, 0f, 1f, 1f)))
            }
            angle.snapTo(0f)
        }
    }
    val color = if (Wain.dark) Color(0xFFD0D7DE) else Color(0xFF414952)
    return drawBehind {
        val barOpacity = if (motion) alpha.value else if (working) 1f else 0f
        if (barOpacity == 0f) return@drawBehind
        rotate(if (motion) angle.value else 0f) {
            drawRoundRect(
                color, topLeft = Offset(center.x - 5.dp.toPx(), center.y - 26.dp.toPx()),
                size = Size(10.dp.toPx(), 2.dp.toPx()), cornerRadius = CornerRadius(1.dp.toPx()), alpha = barOpacity * opacity,
            )
        }
    }
}

/** Keep the zero-duration press feedback in sync with the system animator setting. */
@Composable
private fun botStripMotionEnabled(): Boolean {
    val resolver = LocalContext.current.contentResolver
    val scale = Settings.Global.ANIMATOR_DURATION_SCALE
    var enabled by remember(resolver) { mutableStateOf(Settings.Global.getFloat(resolver, scale, 1f) != 0f) }
    DisposableEffect(resolver) {
        val observer = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) {
                enabled = Settings.Global.getFloat(resolver, scale, 1f) != 0f
            }
        }
        resolver.registerContentObserver(Settings.Global.getUriFor(scale), false, observer)
        observer.onChange(false)
        onDispose { resolver.unregisterContentObserver(observer) }
    }
    return enabled
}

/** A bot's face inside two rings, the empty roster's drawing. */
@Composable
private fun BotArt() {
    Box(Modifier.size(180.dp), contentAlignment = Alignment.Center) {
        val ring = Wain.hairline
        Canvas(Modifier.size(180.dp)) {
            drawCircle(ring, size.minDimension / 2 - 1, style = Stroke(1.dp.toPx()))
            drawCircle(ring, size.minDimension / 3, style = Stroke(1.dp.toPx()))
        }
        BotFace("wain", size = 64.dp)
    }
}

fun androidx.compose.ui.graphics.drawscope.DrawScope.plusGlyph(c: androidx.compose.ui.graphics.Color) {
    val w = 2f
    drawLine(c, androidx.compose.ui.geometry.Offset(12f, 5f), androidx.compose.ui.geometry.Offset(12f, 19f), w, androidx.compose.ui.graphics.StrokeCap.Round)
    drawLine(c, androidx.compose.ui.geometry.Offset(5f, 12f), androidx.compose.ui.geometry.Offset(19f, 12f), w, androidx.compose.ui.graphics.StrokeCap.Round)
}
