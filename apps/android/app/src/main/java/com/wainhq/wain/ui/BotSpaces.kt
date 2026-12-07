package com.wainhq.wain.ui

import com.wainhq.wain.store.botChat
import com.wainhq.wain.store.chatSetting
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.material3.HorizontalDivider
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import com.wainhq.wain.store.moveBot
import com.wainhq.wain.wire.Bot

import com.wainhq.wain.store.botSpaceNames
import com.wainhq.wain.store.botSpacesBlocked

/** Space selection in the roster and creation forms. */
@Composable
fun BotSpacePicker(spaces: List<String>, space: String?, empty: String, pick: (String?) -> Unit) {
    PickMenu("Space", space ?: empty, listOf(null to empty) + spaces.map { it to it }, space, pick)
}

/** The move choices as TalkBack actions. */
fun spaceActions(spaces: List<String>, bot: Bot, move: (String?) -> Unit): List<CustomAccessibilityAction> =
    (listOf(null) + spaces).filter { it != bot.space }.map { space ->
        CustomAccessibilityAction("Move to ${space ?: "No space"}") { move(space); true }
    }

@Composable
fun BotSpaceMenu(
    server: String,
    bot: Bot,
    spaces: List<String>,
    place: MenuPlace,
    /** The desktop sidebar's Edit… and Delete bot…, under a rule; the list's row passes them. */
    edit: (() -> Unit)? = null,
    delete: (() -> Unit)? = null,
    close: () -> Unit,
) {
    val store = LocalStore.current
    val haptics = LocalHapticFeedback.current
    var moving by remember { mutableStateOf(false) }
    val own = bot.space
    val blocked = store.botSpacesBlocked(server)
    fun move(space: String?) {
        close()
        if (space != own) haptics.performHapticFeedback(HapticFeedbackType.LongPress)
        store.moveBot(server, bot, space)
    }
    val setting = store.chatSetting(server, store.botChat(server, bot).lastOrNull()?.id, bot.id)
    AnchoredMenu(place, close) {
        if (!moving) {
            setting?.let { BellExplained(it) }
            BotMenuItem("Move to space", MOVE, enabled = blocked == null, more = true) { moving = true }
            if (blocked != null) Text(blocked, Modifier.padding(start = 46.dp, end = 16.dp, bottom = 8.dp), style = Wain.Font.footnote.copy(color = Wain.secondary))
            if (edit != null || delete != null) HorizontalDivider(Modifier.padding(vertical = 8.dp), color = Wain.hairline)
            edit?.let { BotMenuItem("Edit…", EDIT) { close(); it() } }
            delete?.let { BotMenuItem("Delete bot…", TRASH, tint = Wain.destructive) { close(); it() } }
        } else {
            BotMenuItem("Move to space", BACK, strong = true) { moving = false }
            for (space in listOf(null) + spaces) {
                val here = space == own
                BotMenuItem(space ?: "No space", strong = here, check = here) { move(space) }
            }
        }
    }
}

/** The bot chat's action menu. */
@Composable
fun BotActionsButton(server: String, bot: Bot) {
    val store = LocalStore.current
    var menu by remember { mutableStateOf(false) }
    val spaces = store.botSpaceNames
    Box {
        IconButton({ menu = true }, Modifier.semantics { contentDescription = "Bot actions" }) { Glyph24(20.dp) { moreGlyph(Wain.text) } }
        // Its right edge on the ⋯'s, the board's place for it.
        if (menu) BotSpaceMenu(server, bot, spaces, MenuPlace(above = false, inset = (-208).dp)) { menu = false }
    }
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
 * `margin` keeps it off the status bar. Bottom-anchored above, so the space list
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

/** One 48dp line of a bot menu: an 18dp icon, its label, and a 20dp slot for a chevron or the current space's check. */
@Composable
private fun BotMenuItem(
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

private const val CHEVRON_RIGHT = "m9 6 6 6-6 6"
private const val MOVE = "M3 8h8m-3-3 3 3-3 3m5 5h8m-3-3 3 3-3 3"
private const val BACK = "M19 12H5m6-6-6 6 6 6"
private const val EDIT = "M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"
private const val TRASH = "M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"
private const val CHECK = "m5 12 4 4L19 6"

/** The bot chat's ⋯, Paper's three dots. */
fun DrawScope.moreGlyph(c: Color) {
    for (x in listOf(5f, 12f, 19f)) drawCircle(c, 1.7f, androidx.compose.ui.geometry.Offset(x, 12f))
}
