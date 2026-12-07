package com.wainhq.wain.ui

import androidx.compose.foundation.Canvas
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
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.unit.dp
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.store.botChat
import com.wainhq.wain.store.botSpaceNames
import com.wainhq.wain.store.botSpacesBlocked
import com.wainhq.wain.store.moveBot
import com.wainhq.wain.store.offline
import com.wainhq.wain.store.shownBots
import com.wainhq.wain.wire.Bot

/** The flat bot roster in the selected space. */
@Composable
fun BotsTab(list: LazyListState, nav: TabNav, sheets: TabSheets, machineButton: Boolean) {
    val store = LocalStore.current
    val connected = store.shown.any { store.serverState[it.id] == ConnState.Connected }
    val spaces = store.botSpaceNames
    val space = store.botSpace.takeIf { it in spaces }
    val bots = store.shownBots.filter { (_, bot) -> bot.isInSpace(space) }
    var menuFor by remember { mutableStateOf<String?>(null) }
    var editing by remember { mutableStateOf<Pair<String, Bot>?>(null) }
    var deleting by remember { mutableStateOf<Pair<String, Bot>?>(null) }
    editing?.let { BotSheet(editing = it, close = { editing = null }) }
    deleting?.let { (server, bot) -> DeleteBotConfirm(server, bot) { deleting = null } }
    Column(Modifier.fillMaxSize()) {
        // New bot is the floating button TabsScreen draws over this list (#202).
        TabBar("Bots", sheets, machineButton) {
            IconButton(
                onClick = store::toggleBotsCollapsed,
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
        if (store.botsCollapsed) {
            BotIconStrip(bots) { server, bot -> store.openBot(nav, server, bot) }
            return
        }
        LazyColumn(Modifier.fillMaxSize(), state = list, contentPadding = PaddingValues(top = 4.dp, bottom = 96.dp)) {
            items(bots, key = { (server, bot) -> "$server/${bot.id}" }) { (server, bot) ->
                val id = "$server/${bot.id}"
                val actions = if (store.botSpacesBlocked(server) != null) emptyList()
                else spaceActions(spaces, bot) { store.moveBot(server, bot, it) }
                Box {
                    BotListRow(
                        server, bot, store.botChat(server, bot).lastOrNull(),
                        pressed = menuFor == id, onLongClick = { menuFor = id }, actions = actions,
                    ) { store.openBot(nav, server, bot) }
                    if (menuFor == id) BotSpaceMenu(
                        server, bot, spaces, MenuPlace(above = true, inset = 24.dp),
                        edit = { editing = server to bot }, delete = { deleting = server to bot },
                    ) { menuFor = null }
                }
            }
        }
    }
}

/** Fits whole touch targets inside the roster's current width. */
@Composable
private fun BotIconStrip(bots: List<Pair<String, Bot>>, open: (String, Bot) -> Unit) {
    val store = LocalStore.current
    val density = LocalDensity.current
    val slot = 48.dp * density.fontScale.coerceAtLeast(1f)
    val gap = Wain.Space.s
    BoxWithConstraints(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp)) {
        val capacity = with(density) {
            val gapPx = gap.roundToPx()
            (constraints.maxWidth + gapPx) / (slot.roundToPx() + gapPx)
        }
        val ranked = bots.map { (server, bot) ->
            Triple(server, bot, botAttention(server, bot, store.botChat(server, bot).lastOrNull()))
        }.sortedBy { it.third.priority }
        Row(horizontalArrangement = Arrangement.spacedBy(gap)) {
            for ((server, bot, attention) in ranked.take(capacity)) {
                Box(
                    Modifier.size(slot).clip(RoundedCornerShape(Wain.Radius.md))
                        .clickable(role = Role.Button) { open(server, bot) }
                        .semantics { contentDescription = bot.name }
                        .alpha(if (store.offline(server)) 0.5f else 1f),
                    contentAlignment = Alignment.Center,
                ) { BotAttentionFace(bot, attention) }
            }
        }
    }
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
