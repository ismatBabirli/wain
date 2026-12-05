package com.wainhq.wain.ui

import com.wainhq.wain.store.botChat
import com.wainhq.wain.store.chatSetting
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.material3.HorizontalDivider
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.onLongClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import com.wainhq.wain.model.RollUp
import com.wainhq.wain.model.groupKey
import com.wainhq.wain.model.groupNameProblem
import com.wainhq.wain.store.groupsBlocked
import com.wainhq.wain.store.moveBot
import com.wainhq.wain.store.setBotGroup
import com.wainhq.wain.store.botGroupNames
import com.wainhq.wain.wire.Bot
import kotlinx.coroutines.launch

// Bot groups on the Bots tab (#196): the headers, their menu, a bot's Move to group and the name
// prompt, drawn to the "Android — tabs" boards in "Wain — Design System".

/**
 * A group's header: its name and an always-shown chevron, a tap to collapse or open it, and,
 * while collapsed, the roll-up of what it hides. A long press renames, folds or ungroups it.
 * Filled in the page's colour, since it stays pinned over the rows scrolling under it.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun BotGroupHeader(name: String, collapsed: Boolean, rollUp: RollUp, members: List<Pair<String, Bot>>, groups: List<String>) {
    val store = LocalStore.current
    val haptics = LocalHapticFeedback.current
    var menu by remember { mutableStateOf(false) }
    var renaming by remember { mutableStateOf(false) }
    val key = groupKey(name) ?: return
    val toggle = { store.collapseGroup(key, !collapsed) }
    val ungroup = {
        store.collapseGroup(key, false)
        store.scope.launch { store.setBotGroup(members, null) }
        Unit
    }
    val shown = if (collapsed) rollUp else RollUp(asking = false, unread = false)
    Box(Modifier.fillMaxWidth().background(Wain.page)) {
        Row(
            Modifier.fillMaxWidth()
                .combinedClickable(onClick = toggle, onLongClick = { haptics.performHapticFeedback(HapticFeedbackType.LongPress); menu = true })
                .clearAndSetSemantics {
                    heading()
                    contentDescription = listOf(name, if (collapsed) "collapsed" else "expanded", shown.spoken).filter { it.isNotEmpty() }.joinToString(", ")
                    onClick(if (collapsed) "Expand" else "Collapse") { toggle(); true }
                    onLongClick("Group actions") { menu = true; true }
                    customActions = listOf(
                        CustomAccessibilityAction("Rename group") { renaming = true; true },
                        CustomAccessibilityAction("Ungroup") { ungroup(); true },
                    )
                }
                .padding(start = 16.dp, end = 24.dp, top = 12.dp).heightIn(min = 24.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically) {
                Text(name, Modifier.weight(1f, fill = false), style = Wain.Font.footnote.copy(color = Wain.secondary), maxLines = 1, overflow = TextOverflow.Ellipsis)
                Spacer(Modifier.width(6.dp))
                Glyph24(14.dp) { strokeGlyph(if (collapsed) CHEVRON_RIGHT else CHEVRON_DOWN, Wain.secondary) }
            }
            Row(Modifier.padding(start = 12.dp), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                if (shown.asking) Text("Needs you", style = Wain.Font.footnoteStrong.copy(color = Wain.mark))
                if (shown.unread) Text("Unread", style = Wain.Font.footnoteStrong.copy(color = Wain.add))
            }
        }
        if (menu) AnchoredMenu(MenuPlace(above = false, inset = 18.dp), close = { menu = false }) {
            GroupMenuItem("Rename group…", PENCIL) { menu = false; renaming = true }
            GroupMenuItem(if (collapsed) "Expand" else "Collapse", if (collapsed) CHEVRON_RIGHT else CHEVRON_DOWN) { menu = false; toggle() }
            GroupMenuItem("Ungroup", MINUS) { menu = false; ungroup() }
        }
    }
    if (renaming) GroupNameDialog("Rename group", "Save", groups, initial = name, own = key, close = { renaming = false }) { next ->
        if (next == name) return@GroupNameDialog
        // The collapse rides the new name, as the group does.
        if (collapsed) {
            store.collapseGroup(key, false)
            groupKey(next)?.let { store.collapseGroup(it, true) }
        }
        store.scope.launch { store.setBotGroup(members, next) }
    }
}

/**
 * A bot's group menu, anchored to what opened it: Move to group, whose list of groups replaces
 * it in place, and Remove from group while the bot is in one. The row's long press and, without
 * Remove (`remove`), the bot chat's ⋯ share it, as on iPhone. A server too old to store a group
 * draws Move to group off, with why.
 * New group… closes it and hands over to `newGroup`, whose prompt outlives the menu.
 */
@Composable
fun BotGroupMenu(
    server: String,
    bot: Bot,
    groups: List<String>,
    place: MenuPlace,
    newGroup: () -> Unit,
    remove: Boolean = true,
    /** The desktop sidebar's Edit… and Delete bot…, under a rule; the list's row passes them. */
    edit: (() -> Unit)? = null,
    delete: (() -> Unit)? = null,
    close: () -> Unit,
) {
    val store = LocalStore.current
    val haptics = LocalHapticFeedback.current
    var moving by remember { mutableStateOf(false) }
    val own = groupKey(bot.group)
    val blocked = store.groupsBlocked(server)
    fun move(group: String?) {
        close()
        if (groupKey(group) != own) haptics.performHapticFeedback(HapticFeedbackType.LongPress)
        store.moveBot(server, bot, group)
    }
    val setting = store.chatSetting(server, store.botChat(server, bot).lastOrNull()?.id, bot.id)
    AnchoredMenu(place, close) {
        if (!moving) {
            setting?.let { BellExplained(it) }
            GroupMenuItem("Move to group", MOVE, enabled = blocked == null, more = true) { moving = true }
            if (blocked != null) Text(blocked, Modifier.padding(start = 46.dp, end = 16.dp, bottom = 8.dp), style = Wain.Font.footnote.copy(color = Wain.secondary))
            if (own != null && remove) GroupMenuItem("Remove from group", MINUS) { move(null) }
            if (edit != null || delete != null) HorizontalDivider(Modifier.padding(vertical = 8.dp), color = Wain.hairline)
            edit?.let { GroupMenuItem("Edit…", EDIT) { close(); it() } }
            delete?.let { GroupMenuItem("Delete bot…", TRASH, tint = Wain.destructive) { close(); it() } }
        } else {
            GroupMenuItem("Move to group", BACK, strong = true) { moving = false }
            for (g in groups) {
                val here = groupKey(g) == own
                GroupMenuItem(g, strong = here, check = here) { move(g) }
            }
            GroupMenuItem("New group…", PLUS) { close(); newGroup() }
        }
    }
}

/** A bot chat's ⋯: the list's long-press menu from inside the chat, and its New group… prompt. */
@Composable
fun BotGroupButton(server: String, bot: Bot) {
    val store = LocalStore.current
    var menu by remember { mutableStateOf(false) }
    var naming by remember { mutableStateOf(false) }
    val groups = store.botGroupNames
    Box {
        IconButton({ menu = true }, Modifier.semantics { contentDescription = "Bot actions" }) { Glyph24(20.dp) { moreGlyph(Wain.text) } }
        // Its right edge on the ⋯'s, the board's place for it.
        if (menu) BotGroupMenu(server, bot, groups, MenuPlace(above = false, inset = (-208).dp), newGroup = { naming = true }, remove = false) { menu = false }
    }
    if (naming) GroupNameDialog("New group", "Create", groups, close = { naming = false }) { store.moveBot(server, bot, it) }
}

/** The group items as TalkBack row actions, so a move needs no long press. */
fun groupActions(groups: List<String>, bot: Bot, move: (String?) -> Unit, newGroup: () -> Unit): List<CustomAccessibilityAction> {
    val own = groupKey(bot.group)
    return groups.filter { groupKey(it) != own }.map { g -> CustomAccessibilityAction("Move to $g") { move(g); true } } +
        CustomAccessibilityAction("Move to new group") { newGroup(); true } +
        listOfNotNull(own?.let { CustomAccessibilityAction("Remove from group") { move(null); true } })
}

/** Where a menu sits beside what opened it: `above` or under it, 8dp apart, `inset` in from its left. */
data class MenuPlace(val above: Boolean, val inset: Dp)

/** The boards' menu: a 256dp raised card in a focusable popup, so back and a tap outside close it. */
@Composable
fun AnchoredMenu(place: MenuPlace, close: () -> Unit, items: @Composable () -> Unit) {
    val density = LocalDensity.current
    val position = remember(place, density) {
        with(density) { Position(place.above, place.inset.roundToPx(), 8.dp.roundToPx(), 48.dp.roundToPx()) }
    }
    Popup(position, onDismissRequest = close, properties = PopupProperties(focusable = true)) {
        val shape = RoundedCornerShape(Wain.Radius.md)
        Column(Modifier.width(256.dp).shadow(12.dp, shape).clip(shape).background(Wain.raised).padding(vertical = 8.dp)) { items() }
    }
}

/**
 * Its preferred side where the menu fits there, else the other, else pinned inside the window.
 * `margin` keeps it off the status bar. Bottom-anchored above, so Move to group's longer list
 * grows up from the row as the board draws it.
 */
private class Position(val above: Boolean, val inset: Int, val gap: Int, val margin: Int) : PopupPositionProvider {
    override fun calculatePosition(anchorBounds: IntRect, windowSize: IntSize, layoutDirection: LayoutDirection, popupContentSize: IntSize): IntOffset {
        val x = (anchorBounds.left + inset).coerceIn(0, maxOf(0, windowSize.width - popupContentSize.width))
        val up = anchorBounds.top - gap - popupContentSize.height
        val down = anchorBounds.bottom + gap
        val fitsUp = up >= margin
        val fitsDown = down + popupContentSize.height <= windowSize.height - margin
        val y = when {
            above && fitsUp || !fitsDown && fitsUp -> up
            fitsDown -> down
            else -> windowSize.height - margin - popupContentSize.height
        }
        return IntOffset(x, y.coerceAtLeast(0))
    }
}

/** One 48dp line of a group menu: an 18dp icon, its label, and a 20dp slot for a chevron or the current group's check. */
@Composable
private fun GroupMenuItem(
    label: String,
    icon: String? = null,
    enabled: Boolean = true,
    strong: Boolean = false,
    more: Boolean = false,
    check: Boolean = false,
    /** A destructive item's colour, on its glyph and its words. */
    tint: Color? = null,
    onClick: () -> Unit,
) {
    val ink = tint ?: if (enabled) Wain.text else Wain.tertiary
    Row(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(enabled = enabled, onClick = onClick).padding(horizontal = 16.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        icon?.let { d -> Glyph24(18.dp) { strokeGlyph(d, tint ?: if (enabled) Wain.secondary else Wain.tertiary) } }
        Text(label, Modifier.weight(1f), style = Wain.Font.body.copy(color = ink, fontWeight = if (strong) FontWeight.SemiBold else FontWeight.Normal))
        Box(Modifier.width(20.dp), contentAlignment = Alignment.Center) {
            if (more) Glyph24(17.dp) { strokeGlyph(CHEVRON_RIGHT, ink) }
            if (check) Glyph24(17.dp) { strokeGlyph(CHECK, Wain.text) }
        }
    }
}

/**
 * New group… and Rename group…: a name in a small prompt. A blank name, or another group's in any
 * case, is refused with a line saying why; back or Cancel closes it with nothing changed.
 */
@Composable
fun GroupNameDialog(
    title: String,
    confirm: String,
    groups: List<String>,
    initial: String = "",
    own: String? = null,
    close: () -> Unit,
    done: (String) -> Unit,
) {
    var field by remember { mutableStateOf(TextFieldValue(initial, TextRange(initial.length))) }
    val problem = groupNameProblem(field.text, groups, own)
    // A field left empty says nothing yet: Create is off, and spaces alone get the line.
    val said = problem.takeIf { field.text.isNotEmpty() }
    val take = { if (problem == null) { close(); done(field.text.trim()) } }
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    // The board's prompt, tighter than Material's: 320dp, 16dp in, 12dp between its parts.
    Dialog(close) {
        val card = RoundedCornerShape(Wain.Radius.xl)
        Column(
            Modifier.width(320.dp).shadow(12.dp, card).clip(card).background(Wain.raised).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(title, style = Wain.Font.title)
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("Group name", style = Wain.Font.footnote.copy(color = Wain.secondary))
                val shape = RoundedCornerShape(Wain.Radius.md)
                Box(
                    Modifier.fillMaxWidth().heightIn(min = 44.dp).clip(shape).background(Wain.well)
                        .border(1.dp, if (said != null) Wain.destructive else Wain.tertiary, shape).padding(horizontal = 12.dp, vertical = 11.dp),
                ) {
                    BasicTextField(
                        field, { field = it }, Modifier.fillMaxWidth().focusRequester(focus), textStyle = Wain.Font.body, singleLine = true,
                        cursorBrush = SolidColor(Wain.text),
                        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Words, imeAction = ImeAction.Done),
                        keyboardActions = KeyboardActions(onDone = { take() }),
                    )
                }
                said?.let { Text(it, style = Wain.Font.footnote.copy(color = Wain.destructive)) }
            }
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                PromptButton("Cancel", filled = false, enabled = true, onClick = close)
                PromptButton(confirm, filled = true, enabled = problem == null, onClick = take)
            }
        }
    }
}

/** The prompt's 44dp buttons: Cancel bare, the confirm filled once it can be pressed. */
@Composable
private fun PromptButton(label: String, filled: Boolean, enabled: Boolean, onClick: () -> Unit) {
    val on = filled && enabled
    Box(
        Modifier.heightIn(min = 44.dp).widthIn(min = 76.dp).clip(RoundedCornerShape(Wain.Radius.lg))
            .background(if (on) Wain.primary else Color.Transparent).clickable(enabled = enabled, onClick = onClick).padding(horizontal = 12.dp),
        contentAlignment = Alignment.Center,
    ) {
        val color = when { on -> Wain.onPrimary; enabled -> Wain.text; else -> Wain.tertiary }
        Text(label, style = Wain.Font.body.copy(fontWeight = FontWeight.SemiBold, color = color))
    }
}


// The boards' icons, as Paper draws them on the 24-unit grid.
private const val CHEVRON_RIGHT = "m9 6 6 6-6 6"
private const val CHEVRON_DOWN = "m6 9 6 6 6-6"
private const val MOVE = "M3 8h8m-3-3 3 3-3 3m5 5h8m-3-3 3 3-3 3"
private const val MINUS = "M5 12h14"
private const val PLUS = "M12 5v14M5 12h14"
private const val BACK = "M19 12H5m6-6-6 6 6 6"
private const val EDIT = "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"
private const val TRASH = "M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"
private const val CHECK = "m5 12 4 4L19 6"
private const val PENCIL = "M5 16v3h3l10-10-3-3L5 16zm9-9 3 3"

/** The bot chat's ⋯, Paper's three dots. */
fun DrawScope.moreGlyph(c: Color) {
    for (x in listOf(5f, 12f, 19f)) drawCircle(c, 1.7f, androidx.compose.ui.geometry.Offset(x, 12f))
}
