package com.wainhq.wain.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.unit.dp
import com.wainhq.wain.model.BotSection
import com.wainhq.wain.model.RollUp
import com.wainhq.wain.model.botOrder
import com.wainhq.wain.model.botSections
import com.wainhq.wain.model.groupKey
import com.wainhq.wain.model.shortNames
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.store.allBots
import com.wainhq.wain.store.botChat
import com.wainhq.wain.store.botGroupNames
import com.wainhq.wain.store.botRank
import com.wainhq.wain.store.groupsBlocked
import com.wainhq.wain.store.moveBot
import com.wainhq.wain.store.shownBots
import com.wainhq.wain.wire.Bot

/**
 * The roster: every bot on the shown machines. With no group, waiting ones first, as before
 * groups; with one (#196), the desktop's order: the ungrouped bots, then each group under a
 * header that folds and stays pinned while its bots scroll by.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun BotsTab(list: LazyListState, nav: TabNav, sheets: TabSheets, machineButton: Boolean) {
    val store = LocalStore.current
    val connected = store.shown.any { store.serverState[it.id] == ConnState.Connected }
    val shown = store.shownBots
    val sections = botSections(shown) { it.second.group }
    val grouped = sections.any { it.key != null }
    val runs = if (grouped) sections else listOf(BotSection(null, null, botOrder(shown) { (s, b) -> store.botRank(s, b) }))
    val bots = shown
    val groups = store.botGroupNames
    // The row whose menu is open, and the bot New group… is naming one for.
    var menuFor by remember { mutableStateOf<String?>(null) }
    var naming by remember { mutableStateOf<Pair<String, Bot>?>(null) }
    var editing by remember { mutableStateOf<Pair<String, Bot>?>(null) }
    var deleting by remember { mutableStateOf<Pair<String, Bot>?>(null) }
    editing?.let { BotSheet(editing = it, close = { editing = null }) }
    deleting?.let { (server, bot) -> DeleteBotConfirm(server, bot) { deleting = null } }
    naming?.let { (server, bot) ->
        GroupNameDialog("New group", "Create", groups, close = { naming = null }) { store.moveBot(server, bot, it) }
    }
    Column(Modifier.fillMaxSize()) {
        // New bot is the floating button TabsScreen draws over this list (#202).
        TabBar("Bots", sheets, machineButton)
        if (bots.isEmpty()) {
            val where = store.shown.singleOrNull()?.name?.let { "$it has none yet." } ?: "None of your machines has one yet."
            EmptyScreen({ BotArt() }, "No bots yet", "A bot is one chat that hands work to tasks and tells you when they're done. $where") {
                if (connected) LightButton("New bot", leading = { Glyph24(18.dp) { plusGlyph(Wain.onPrimary) } }, onClick = sheets.newBot)
            }
            return
        }
        LazyColumn(Modifier.fillMaxSize(), state = list, contentPadding = PaddingValues(top = 4.dp, bottom = 96.dp)) {
            for (section in runs) {
                val key = section.key
                val folded = key != null && key in store.collapsedGroups
                if (key != null) stickyHeader(key = "group:$key") {
                    val ranks = section.items.map { (s, b) -> store.botRank(s, b) }
                    BotGroupHeader(section.name!!, folded, RollUp(ranks.any { it.waiting }, ranks.any { it.unread }),
                        store.allBots.filter { groupKey(it.second.group) == key }, groups)
                }
                if (folded) continue
                val names = section.name?.let { group -> shortNames(section.items.map { it.second.name }, group) }
                // The group rides the key: a bot moved under a new header is a new row, or the list
                // holds the old one in place and the header lands pinned over it.
                itemsIndexed(section.items, key = { _, (s, b) -> "$s/${b.id}/$key" }) { i, (server, bot) ->
                    val id = "$server/${bot.id}"
                    val actions = if (store.groupsBlocked(server) != null) emptyList()
                    else groupActions(groups, bot, move = { store.moveBot(server, bot, it) }, newGroup = { naming = server to bot })
                    Box {
                        BotListRow(
                            server, bot, store.botChat(server, bot).lastOrNull(), label = names?.get(i) ?: bot.name,
                            pressed = menuFor == id, onLongClick = { menuFor = id }, actions = actions,
                        ) { store.openBot(nav, server, bot) }
                        if (menuFor == id) BotGroupMenu(
                            server, bot, groups, MenuPlace(above = true, inset = 24.dp), newGroup = { naming = server to bot },
                            edit = { editing = server to bot }, delete = { deleting = server to bot },
                        ) { menuFor = null }
                    }
                }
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
