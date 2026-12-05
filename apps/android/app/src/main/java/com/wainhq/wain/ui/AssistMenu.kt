package com.wainhq.wain.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Description
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntRect
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Popup
import androidx.compose.ui.window.PopupPositionProvider
import androidx.compose.ui.window.PopupProperties
import com.wainhq.wain.model.Assist
import com.wainhq.wain.store.cachedSlashCommands
import com.wainhq.wain.store.searchFiles
import com.wainhq.wain.store.slashCommands
import com.wainhq.wain.store.warmFileIndex
import com.wainhq.wain.wire.FileMatch
import com.wainhq.wain.wire.SlashCommand
import kotlinx.coroutines.delay

/**
 * What the composer's pickers read: the session's server, folder and the agent the next message
 * goes to. `files` is off in a bot's chat, whose folder holds its notes, not a project.
 */
data class AssistSource(val server: String, val cwd: String, val harness: String, val files: Boolean = true)

/**
 * How far up a dock's floating picker may reach, in window pixels: the top of the chat over the
 * dock, so it stops under the title bar at large font sizes. Zero is the window's top.
 */
val LocalAssistTop = compositionLocalOf { 0f }

/** Said instead of an empty list once the agent has answered with none. The desktop's words. */
private const val NO_COMMANDS = "This agent publishes no slash commands"

/** Spaces out searches while typing fast; the search itself is quick, the round trip isn't. */
private const val DEBOUNCE_MS = 60L

/**
 * The field's value with its caret, following `text` when something else moves it (a send, a
 * cancelled prompt put back). The caret is what tells the pickers which token is being typed.
 */
@Composable
internal fun rememberCaretValue(text: String): Pair<TextFieldValue, (TextFieldValue) -> Unit> {
    var value by remember { mutableStateOf(TextFieldValue(text, TextRange(text.length))) }
    val shown = if (value.text == text) value else TextFieldValue(text, TextRange(text.length))
    return shown to { value = it }
}

/**
 * The `/` and `@` pickers, the desktop composer's: a leading `/` lists the agent's commands, an
 * `@` opening a word searches the project's files. A pick hands back the new text and caret.
 * Draws nothing while the caret is in neither. `above` floats it in a popup over what sits above
 * the field, `width` wide and at most `room` tall; otherwise it lays out where it is put.
 */
@Composable
fun AssistMenu(source: AssistSource?, value: TextFieldValue, pick: (TextFieldValue) -> Unit, above: Boolean = false, width: Dp? = null, room: Dp = Dp.Infinity) {
    val store = LocalStore.current
    source ?: return
    val caret = value.selection.start
    // Never both: a `/` at position zero opens a token no `@` does.
    val slash = Assist.slashQuery(value.text, caret)
    val mention = if (source.files) Assist.mention(value.text, caret) else null

    var commands by remember(source) { mutableStateOf(cachedSlashCommands(source.server, source.cwd, source.harness)) }
    LaunchedEffect(source, slash != null) {
        if (slash != null && commands == null) commands = store.slashCommands(source.server, source.cwd, source.harness)
    }
    // Indexing walks the tree, so it starts with the folder, not with the first `@`.
    LaunchedEffect(source) { if (source.files) store.warmFileIndex(source.server, source.cwd) }

    var files by remember(source) { mutableStateOf(emptyList<FileMatch>()) }
    var showing by remember(source) { mutableStateOf(false) }
    val query = mention?.query
    LaunchedEffect(source, query) {
        if (query == null) { files = emptyList(); showing = false; return@LaunchedEffect }
        // A first read has nothing on screen to protect, so a fresh `@` opens without the wait.
        if (showing) delay(DEBOUNCE_MS)
        // A failed refresh keeps the list being read rather than emptying it.
        store.searchFiles(source.server, source.cwd, query)?.let { files = it; showing = true }
    }

    fun apply(edit: Assist.Edit) = pick(TextFieldValue(edit.text, TextRange(edit.caret)))

    val all = commands
    val matches = if (slash != null && all != null) Assist.filterCommands(all, slash) else emptyList()
    val card: (@Composable () -> Unit)? = when {
        slash != null && all != null && all.isEmpty() -> ({ MenuCard(width, room) { MenuNote(NO_COMMANDS) } })
        matches.isNotEmpty() -> ({
            MenuCard(width, room) {
                MenuList("Commands", matches, remember(slash) { LazyListState() }, { it.name }) { i, c ->
                    CommandRow(c, i == 0) { apply(Assist.applyCommand(value.text, c.name)) }
                }
            }
        })
        mention != null && files.isNotEmpty() -> ({
            MenuCard(width, room) {
                MenuList("Files", files, remember(files) { LazyListState() }, { it.path }) { i, f ->
                    FileRow(f, i == 0) { apply(Assist.applyMention(value.text, mention, f.path)) }
                }
            }
        })
        else -> null
    }
    card ?: return
    // Not focusable, so the keyboard stays on the field while a row is tapped.
    if (above) Popup(Above, properties = PopupProperties(focusable = false)) { card() } else card()
}

/** Over the field, a gap above it, and never off the window's top. */
private object Above : PopupPositionProvider {
    override fun calculatePosition(anchorBounds: IntRect, windowSize: IntSize, layoutDirection: LayoutDirection, popupContentSize: IntSize): IntOffset =
        IntOffset(anchorBounds.left, (anchorBounds.top - popupContentSize.height).coerceAtLeast(0))
}

@Composable
private fun MenuCard(width: Dp?, room: Dp, content: @Composable () -> Unit) {
    val shape = RoundedCornerShape(Wain.Radius.tile)
    // Room above the card is the gap to the field; drawn inside the popup so the shadow isn't cut.
    // A row and a bit at the least, however little room there is.
    Box(Modifier.then(if (width != null) Modifier.width(width) else Modifier.fillMaxWidth())
        .heightIn(max = room.coerceAtLeast(104.dp)).padding(bottom = 8.dp)) {
        Column(
            Modifier.fillMaxWidth().shadow(16.dp, shape, ambientColor = Wain.shadow, spotColor = Wain.shadow).clip(shape)
                .background(Wain.menu).border(0.5.dp, Wain.hairline, shape).padding(6.dp),
        ) { content() }
    }
}

@Composable
private fun <T> MenuList(title: String, rows: List<T>, state: LazyListState, key: (T) -> Any, row: @Composable (Int, T) -> Unit) {
    Text(title, Modifier.padding(start = 12.dp, end = 12.dp, top = 6.dp, bottom = 4.dp).semantics { heading() },
        style = Wain.Font.footnoteStrong.copy(color = Wain.tertiary))
    // Three rows and a sliver of a fourth, more at a large font, so a longer list reads as one to scroll.
    val scale = LocalDensity.current.fontScale.coerceIn(1f, 1.6f)
    LazyColumn(Modifier.heightIn(max = 232.dp * scale), state) {
        itemsIndexed(rows, key = { _, r -> key(r) }) { i, r -> row(i, r) }
    }
}

@Composable
private fun MenuNote(text: String) =
    Text(text, Modifier.fillMaxWidth().padding(12.dp), style = Wain.Font.footnote.copy(color = Wain.secondary))

/** One row, the top one lit as the best match. */
@Composable
private fun MenuRow(top: Boolean, vertical: Dp, onClick: () -> Unit, content: @Composable () -> Unit) {
    val shape = RoundedCornerShape(Wain.Radius.sm)
    Box(
        Modifier.fillMaxWidth().heightIn(min = 48.dp).clip(shape).background(if (top) Wain.selected else Color.Transparent)
            .clickable(onClick = onClick).padding(horizontal = 12.dp, vertical = vertical),
        contentAlignment = Alignment.CenterStart,
    ) { content() }
}

/** `/name` and what it takes, its description under it. */
@Composable
private fun CommandRow(c: SlashCommand, top: Boolean, onClick: () -> Unit) {
    MenuRow(top, 9.dp, onClick) {
        Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text("/${c.name}", Modifier.alignByBaseline().weight(1f, fill = false), style = Wain.Font.body.copy(fontWeight = FontWeight.SemiBold))
                if (c.argumentHint.isNotBlank()) Text(c.argumentHint, Modifier.alignByBaseline(), style = Wain.Font.footnote.copy(color = Wain.tertiary))
            }
            if (c.description.isNotBlank()) Text(c.description, style = Wain.Font.footnote.copy(color = Wain.secondary))
        }
    }
}

/** The file's name over its folder, the folder cut from the front where it runs long. */
@Composable
private fun FileRow(f: FileMatch, top: Boolean, onClick: () -> Unit) {
    MenuRow(top, 8.dp, onClick) {
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Icon(Icons.Outlined.Description, null, Modifier.padding(top = 2.dp).size(20.dp), tint = Wain.tertiary)
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                Text(f.name.ifEmpty { f.path.substringAfterLast('/') }, style = Wain.Font.body.copy(fontWeight = FontWeight.Medium))
                if (f.dir.isNotEmpty()) Text(f.dir, style = Wain.Font.footnote.copy(color = Wain.tertiary), maxLines = 1, overflow = TextOverflow.StartEllipsis)
            }
        }
    }
}
