package com.wainhq.wain.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.OpenInNew
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Key
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.VerifiedUser
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.Search
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathOperation
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.layout
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.wainhq.wain.model.Item
import com.wainhq.wain.model.SECRET_SEARCH_AFTER
import com.wainhq.wain.model.SecretField
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.model.matchSecrets
import com.wainhq.wain.model.secretCardReady
import com.wainhq.wain.model.secretReply
import com.wainhq.wain.store.Store
import com.wainhq.wain.wire.Bot
import com.wainhq.wain.wire.Payload
import com.wainhq.wain.wire.RestartCut
import com.wainhq.wain.wire.SecretAnswer
import com.wainhq.wain.wire.SecretRequest
import com.wainhq.wain.wire.SecretTask
import kotlinx.coroutines.launch

// SecretRequest.tsx and its lines in EventRow.tsx, restated for the phone. docs/secrets.md holds the rules.

/** Opens a chat from anywhere a line names one: a secret's task or bot. */
val LocalOpenSession = staticCompositionLocalOf<((SessionKey) -> Unit)?> { null }

/** Who a card or line names: a task or a bot, its face and name, and its machine where it runs elsewhere. */
data class SecretParty(val seed: String, val bot: Bot?, val title: String, val machine: String?, val key: SessionKey?)

private enum class Answer { Paste, Saved, Decline }

/** The card's buttons and field: one height, the item radius AskCard's rows use. */
private val CONTROL = 40.dp
/** The title's key sits in a small tile of its own. */
private val KEY_TILE = 28.dp
private val controlShape = RoundedCornerShape(Wain.Radius.md)
// Text-tinted, as AskCard's rows are, so the field reads in light mode too.
private val fieldFill get() = Wain.text.copy(alpha = 0.08f)

/**
 * An agent asking for a token or password with `wain secret request`. The value goes from this
 * field to the server answering, which writes it to an owner-only file and tells the agent the
 * path; it never enters the transcript. It lives in plain `remember`, never saved state, and is
 * cleared once sent.
 *
 * `asker` is set only where the card sits in someone else's chat — a bot's chat drawing its task's
 * ask — since in its own chat the asker is the chat.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SecretCard(key: SessionKey, request: SecretRequest, asker: SecretParty?, modifier: Modifier = Modifier) {
    val store = LocalStore.current
    val haptics = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val closest = request.closest
    val saved = request.savedNames
    var pasting by remember { mutableStateOf(closest == null) }
    var pick by remember { mutableStateOf(closest ?: saved.firstOrNull() ?: request.name) }
    var value by remember { mutableStateOf("") }
    var keep by remember { mutableStateOf(false) }
    var auto by remember { mutableStateOf(false) }
    var sending by remember { mutableStateOf<Answer?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var picking by remember { mutableStateOf(false) }
    val busy = sending != null
    // Using it without asking keeps a pasted one, so Save reads as on while that is.
    val keeps = keep || auto
    val title = request.label ?: request.name

    fun send(answer: Answer) {
        val pasted = value.trim()
        if (busy || (answer == Answer.Paste && pasted.isEmpty())) return
        sending = answer
        error = null
        scope.launch {
            try {
                store.answerSecret(
                    key, request.requestId,
                    value = if (answer == Answer.Paste) pasted else null,
                    keep = answer == Answer.Paste && keeps,
                    useSaved = answer == Answer.Saved,
                    always = answer != Answer.Decline && auto,
                    from = if (answer == Answer.Saved) pick else null,
                )
                value = ""
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
            } catch (e: Exception) {
                error = e.message ?: "Couldn't answer"
                sending = null
            }
        }
    }

    val decline = @Composable {
        // A 36dp target riding the title's 20dp line, so it moves nothing around it.
        Box(
            Modifier
                .rideLine(20.dp)
                .size(36.dp)
                .offset(x = 8.dp)
                .clip(CircleShape)
                .clickable(enabled = !busy) { send(Answer.Decline) }
                .semantics { contentDescription = "Decline" },
            contentAlignment = Alignment.Center,
        ) { Icon(Icons.Filled.Close, null, Modifier.size(18.dp), tint = Wain.secondary) }
    }

    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Column(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(Wain.Radius.group))
                .background(Wain.well)
                .border(1.dp, Wain.hairline, RoundedCornerShape(Wain.Radius.group))
                .padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 16.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                asker?.let { party ->
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        val open = LocalOpenSession.current
                        Row(
                            Modifier.weight(1f).clip(RoundedCornerShape(6.dp))
                                .clickable(enabled = party.key != null && open != null) { party.key?.let { open?.invoke(it) } },
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            if (party.bot != null) BotFace(party.bot, 18.dp) else BotFace(party.seed, size = 18.dp)
                            Text(party.title, Modifier.weight(1f, fill = false), style = Wain.Font.subhead.copy(color = Wain.secondary), maxLines = 1, overflow = TextOverflow.Ellipsis)
                            party.machine?.let { MachineMark(it) }
                        }
                        decline()
                    }
                }
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(verticalAlignment = Alignment.Top) {
                        Row(Modifier.weight(1f), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            KeyTile()
                            // Its first line centred on the tile; a long title wraps under it.
                            Text(title, Modifier.padding(top = (KEY_TILE - 20.dp) / 2), style = Wain.Font.subhead.copy(fontWeight = FontWeight.SemiBold))
                        }
                        if (asker == null) Box(Modifier.height(KEY_TILE), contentAlignment = Alignment.Center) { decline() }
                    }
                    ReasonLine(request.reason, request.url)
                }
            }

            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (pasting) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        if (closest != null) Box(
                            // Its icon lines up with the card's text edge; no tooltip, as on the desktop.
                            Modifier.pullStart(10.dp).size(CONTROL).clip(CircleShape).clickable(enabled = !busy) { pasting = false }
                                .semantics { contentDescription = "Use saved" },
                            contentAlignment = Alignment.Center,
                        ) { Icon(Icons.AutoMirrored.Filled.ArrowBack, null, Modifier.size(20.dp), tint = Wain.secondary) }
                        Box(
                            Modifier.weight(1f).height(CONTROL).clip(controlShape).background(fieldFill).padding(horizontal = 12.dp),
                            contentAlignment = Alignment.CenterStart,
                        ) {
                            if (value.isEmpty()) Text("Paste the value", style = Wain.Font.subhead.copy(color = Wain.tertiary), maxLines = 1)
                            BasicTextField(
                                value, { value = it; error = null },
                                Modifier.fillMaxWidth().semantics { contentDescription = title },
                                enabled = !busy,
                                singleLine = true,
                                textStyle = Wain.Font.subhead.copy(fontFamily = FontFamily.Monospace),
                                cursorBrush = SolidColor(Wain.text),
                                // A password keyboard learns nothing; no autofill hint, so no password manager offers to keep it.
                                visualTransformation = PasswordVisualTransformation(),
                                keyboardOptions = KeyboardOptions(
                                    capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false,
                                    keyboardType = KeyboardType.Password, imeAction = ImeAction.Send,
                                ),
                                keyboardActions = KeyboardActions(onSend = { send(Answer.Paste) }),
                            )
                        }
                        // Full strength while disabled: the card's answer is always this.
                        FilledButton(
                            if (sending == Answer.Paste) "Sharing…" else "Share",
                            enabled = !busy && value.isNotBlank(),
                            icon = { Icon(Icons.Filled.VerifiedUser, null, Modifier.size(18.dp), tint = Wain.onPrimary) },
                        ) { send(Answer.Paste) }
                    }
                } else {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Row(horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                            val split = saved.size > 1
                            FilledButton(
                                buildAnnotatedString {
                                    append("Use saved ")
                                    withStyle(SpanStyle(fontFamily = FontFamily.Monospace)) { append(pick) }
                                },
                                enabled = !busy,
                                shape = if (split) RoundedCornerShape(topStart = Wain.Radius.md, bottomStart = Wain.Radius.md) else controlShape,
                                modifier = Modifier.widthIn(max = 240.dp),
                                icon = { Icon(Icons.Filled.Key, null, Modifier.size(16.dp), tint = Wain.onPrimary) },
                            ) { send(Answer.Saved) }
                            if (split) Box(
                                Modifier.size(CONTROL).clip(RoundedCornerShape(topEnd = Wain.Radius.md, bottomEnd = Wain.Radius.md))
                                    .background(Wain.primary).clickable(enabled = !busy) { picking = true }
                                    .semantics { contentDescription = "Pick another saved secret" },
                                contentAlignment = Alignment.Center,
                            ) { Icon(Icons.Filled.KeyboardArrowDown, null, Modifier.size(20.dp), tint = Wain.onPrimary) }
                        }
                        Text(
                            "Paste a new one",
                            Modifier.height(CONTROL).clip(controlShape).clickable(enabled = !busy) { pasting = true }
                                .padding(horizontal = 12.dp).wrapLine(),
                            style = Wain.Font.subhead.copy(color = Wain.secondary),
                        )
                    }
                }

                Column {
                    if (pasting) SwitchLine("Save to Vault", keeps, enabled = !busy && !auto) { keep = it }
                    SwitchLine("Let agents use it without asking you", auto, enabled = !busy) { auto = it }
                }

                error?.let { Text(sentence(it), style = Wain.Font.footnote.copy(color = Wain.destructive)) }
            }
        }
        if (pasting) Text(lifeLine(keeps, request.task), Modifier.padding(horizontal = 16.dp), style = Wain.Font.footnote.copy(color = Wain.tertiary))
    }
    if (picking) SecretPicker(saved, pick, request.name, store.name(key.server), { pick = it }) { picking = false }
}

/**
 * Several names one `wain secret request` asked at once, the desktop's `SecretGroupRequest`: a row
 * each, its field with Save to Vault and Auto as icon toggles, and a × that folds the row to its
 * struck name until Share. One Share answers them all in one call, so the agent gets one prompt;
 * the card's own × declines every row.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SecretGroupCard(key: SessionKey, asks: List<SecretRequest>, asker: SecretParty?, modifier: Modifier = Modifier) {
    val store = LocalStore.current
    val haptics = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    // Keyed by request id, so a row taken back leaves and the rest keep what was typed.
    val fields = remember { mutableStateMapOf<String, SecretField>() }
    val focus = remember { mutableMapOf<String, FocusRequester>() }
    fun fieldOf(ask: SecretRequest) = fields[ask.requestId] ?: SecretField.fresh(ask)
    fun setField(ask: SecretRequest, change: (SecretField) -> SecretField) { fields[ask.requestId] = change(fieldOf(ask)) }
    var sending by remember { mutableStateOf<Answer?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var picking by remember { mutableStateOf<SecretRequest?>(null) }
    val busy = sending != null
    val first = asks.first()
    val all = asks.map(::fieldOf)
    val ready = secretCardReady(all)
    val pasted = all.filter { !it.declined && it.pasting }
    val kept = pasted.count { it.keep || it.auto }
    // While it sends, everything but Share fades.
    val fade = Modifier.alpha(if (busy) 0.5f else 1f)

    fun send(declineAll: Boolean) {
        if (busy) return
        if (!declineAll) {
            // Send on a field with another still empty goes on to that one.
            asks.firstOrNull { fieldOf(it).let { f -> !f.declined && f.pasting && !f.filled } }?.let {
                focus[it.requestId]?.requestFocus()
                return
            }
            if (!ready) return
        }
        sending = if (declineAll) Answer.Decline else Answer.Paste
        error = null
        val answers = asks.map { secretReply(it.requestId, fieldOf(it), declineAll) }
        scope.launch {
            try {
                store.answerSecrets(key, answers)
                fields.clear()
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
            } catch (e: Exception) {
                error = e.message ?: "Couldn't answer"
                sending = null
            }
        }
    }

    val decline = @Composable { CloseTarget("Decline", enabled = !busy) { send(true) } }

    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Column(
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(Wain.Radius.group))
                .background(Wain.well)
                .border(1.dp, Wain.hairline, RoundedCornerShape(Wain.Radius.group))
                .padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 16.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Column(fade, verticalArrangement = Arrangement.spacedBy(10.dp)) {
                asker?.let { party ->
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        val open = LocalOpenSession.current
                        FlowRow(
                            Modifier.weight(1f).clip(RoundedCornerShape(6.dp))
                                .clickable(enabled = party.key != null && open != null) { party.key?.let { open?.invoke(it) } },
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            val mid = Modifier.align(Alignment.CenterVertically)
                            if (party.bot != null) BotFace(party.bot, 18.dp, mid) else BotFace(party.seed, size = 18.dp, modifier = mid)
                            Text(party.title, mid, style = Wain.Font.subhead.copy(color = Wain.secondary))
                            party.machine?.let { Box(mid) { MachineMark(it) } }
                        }
                        decline()
                    }
                }
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        KeyTile()
                        Text(first.label ?: "${asks.size} secrets", Modifier.weight(1f), style = Wain.Font.subhead.copy(fontWeight = FontWeight.SemiBold))
                        if (asker == null) decline()
                    }
                    ReasonLine(first.reason, first.url)
                }
            }

            Column(fade) {
                asks.forEachIndexed { i, ask ->
                    if (i > 0) Box(Modifier.fillMaxWidth().height(1.dp).background(Wain.hairline))
                    GroupRow(
                        ask, fieldOf(ask), busy,
                        focus = focus.getOrPut(ask.requestId) { FocusRequester() },
                        set = { change -> error = null; setField(ask, change) },
                        pick = { picking = ask },
                        send = { send(false) },
                    )
                }
            }

            // Full width on a phone, where the rows above fill the card; a tablet's wider card keeps it at its size.
            val phone = LocalConfiguration.current.smallestScreenWidthDp < 600
            FilledButton(
                if (sending == Answer.Paste) "Sharing…" else "Share",
                enabled = !busy && ready,
                modifier = (if (phone) Modifier.fillMaxWidth() else Modifier).alpha(if (ready || busy) 1f else 0.5f),
                icon = { Icon(Icons.Filled.VerifiedUser, null, Modifier.size(18.dp), tint = Wain.onPrimary) },
            ) { send(false) }

            error?.let { Text(sentence(it), style = Wain.Font.footnote.copy(color = Wain.destructive)) }
        }
        if (pasted.isNotEmpty()) Text(
            lifeLine(kept > 0 && kept == pasted.size, first.task, some = kept in 1 until pasted.size),
            Modifier.padding(horizontal = 16.dp).then(fade),
            style = Wain.Font.footnote.copy(color = Wain.tertiary),
        )
    }
    picking?.let { ask ->
        SecretPicker(ask.savedNames, fieldOf(ask).pick, ask.name, store.name(key.server), { p -> setField(ask) { it.copy(pick = p) } }) { picking = null }
    }
}

/** A grouped card's row: the name with its switch and ×, then the field and its toggles. Declined, the struck name and Undo. */
@Composable
private fun GroupRow(
    ask: SecretRequest,
    field: SecretField,
    busy: Boolean,
    focus: FocusRequester,
    set: ((SecretField) -> SecretField) -> Unit,
    pick: () -> Unit,
    send: () -> Unit,
) {
    val nameStyle = Wain.Font.subhead.copy(fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Medium)
    if (field.declined) {
        NameLine(
            8.dp, Modifier.padding(vertical = 6.dp),
            name = { Text(ask.name, style = nameStyle.copy(color = Wain.tertiary, textDecoration = TextDecoration.LineThrough)) },
        ) { RowLink("Undo", strong = true, enabled = !busy) { set { it.copy(declined = false) } } }
        return
    }
    Column(Modifier.fillMaxWidth().padding(top = 8.dp, bottom = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        NameLine(4.dp, wrap = ask.closest == null, name = { Text(ask.name, style = nameStyle.copy(color = Wain.text)) }) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                // On the name's line, so the field keeps the row's whole width.
                if (ask.closest != null) RowLink(if (field.pasting) "Use saved" else "Paste a new one", strong = false, enabled = !busy) {
                    set { it.copy(pasting = !it.pasting) }
                }
                // The pasted text goes with the field it was typed in.
                CloseTarget("Decline ${ask.name}", enabled = !busy) { set { it.copy(declined = true, value = "") } }
            }
        }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (field.pasting) Box(
                Modifier.weight(1f).heightIn(min = CONTROL).clip(controlShape).background(fieldFill).padding(horizontal = 12.dp),
                contentAlignment = Alignment.CenterStart,
            ) {
                if (field.value.isEmpty()) Text("Paste the value", style = Wain.Font.subhead.copy(color = Wain.tertiary), maxLines = 1)
                BasicTextField(
                    field.value, { v -> set { it.copy(value = v) } },
                    Modifier.fillMaxWidth().focusRequester(focus).semantics { contentDescription = ask.name },
                    enabled = !busy,
                    singleLine = true,
                    textStyle = Wain.Font.subhead.copy(fontFamily = FontFamily.Monospace, color = Wain.text),
                    cursorBrush = SolidColor(Wain.text),
                    // A password keyboard learns nothing; no autofill hint, so no password manager offers to keep it.
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(
                        capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false,
                        keyboardType = KeyboardType.Password, imeAction = ImeAction.Send,
                    ),
                    keyboardActions = KeyboardActions(onSend = { send() }),
                )
            } else Row(Modifier.weight(1f).height(IntrinsicSize.Min), horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                // What this row sends, split with the picker where more than one is saved.
                val many = ask.savedNames.size > 1
                val start = if (many) RoundedCornerShape(topStart = Wain.Radius.md, bottomStart = Wain.Radius.md) else controlShape
                Row(
                    Modifier.weight(1f).heightIn(min = CONTROL).clip(start).background(Wain.primary)
                        .clickable(enabled = !busy && many, onClick = pick).padding(horizontal = 14.dp)
                        .semantics(mergeDescendants = true) { contentDescription = "Use saved ${field.pick}" },
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(Icons.Filled.Key, null, Modifier.size(16.dp), tint = Wain.onPrimary)
                    Text("Use saved", style = Wain.Font.pill.copy(color = Wain.onPrimary))
                }
                if (many) Box(
                    Modifier.width(CONTROL).fillMaxHeight().clip(RoundedCornerShape(topEnd = Wain.Radius.md, bottomEnd = Wain.Radius.md))
                        .background(Wain.primary).clickable(enabled = !busy, onClick = pick)
                        .semantics { contentDescription = "Pick another saved secret" },
                    contentAlignment = Alignment.Center,
                ) { Icon(Icons.Filled.KeyboardArrowDown, null, Modifier.size(20.dp), tint = Wain.onPrimary) }
            }
            // Use saved keeps nothing new, so it has no lock and its button takes that room.
            if (field.pasting) IconToggle(field.keep || field.auto, "Save to Vault", enabled = !busy && !field.auto, { set { it.copy(keep = !it.keep) } }) { tint ->
                Icon(Icons.Filled.Lock, null, Modifier.size(18.dp), tint = tint)
            }
            IconToggle(field.auto, "Let agents use it without asking you", enabled = !busy, { set { it.copy(auto = !it.auto) } }) { tint ->
                NewBotGlyph(tint, 18.dp)
            }
        }
    }
}

/**
 * The name beside what follows it while it fits there whole, or, with [wrap], while 150dp of it
 * still fits, the name taking the rest and wrapping inside it; otherwise what follows drops to its
 * own line, at the end. A link never splits a name, as on the iPhone; a lone × does, as drawn.
 */
@Composable
private fun NameLine(gap: Dp, modifier: Modifier = Modifier, wrap: Boolean = true, name: @Composable () -> Unit, trailing: @Composable () -> Unit) {
    Layout(listOf(name, trailing), modifier.fillMaxWidth()) { (n, t), c ->
        val width = c.maxWidth
        val end = t.first().measure(Constraints(maxWidth = width))
        val g = gap.roundToPx()
        val room = width - g - end.width
        val one = n.first().maxIntrinsicWidth(Constraints.Infinity) <= room || (wrap && 150.dp.roundToPx() <= room)
        val nameWidth = if (one) room else width
        val text = n.first().measure(Constraints.fixedWidth(nameWidth))
        val height = if (one) maxOf(text.height, end.height) else text.height + end.height
        layout(width, height) {
            if (one) {
                text.placeRelative(0, (height - text.height) / 2)
                end.placeRelative(width - end.width, (height - end.height) / 2)
            } else {
                text.placeRelative(0, 0)
                end.placeRelative(width - end.width, text.height)
            }
        }
    }
}

/** A row's text button on the name's line: Undo, or the switch between pasting and a saved one. */
@Composable
private fun RowLink(label: String, strong: Boolean, enabled: Boolean, onClick: () -> Unit) {
    Box(
        Modifier.heightIn(min = 48.dp).clip(RoundedCornerShape(Wain.Radius.sm)).clickable(enabled = enabled, onClick = onClick).padding(horizontal = 8.dp),
        contentAlignment = Alignment.Center,
    ) {
        val style = if (strong) Wain.Font.subhead.copy(fontWeight = FontWeight.SemiBold, color = Wain.text) else Wain.Font.subhead.copy(color = Wain.secondary)
        Text(label, style = style, maxLines = 1)
    }
}

/** Filled while on, the field's tint while off. */
@Composable
private fun IconToggle(on: Boolean, label: String, enabled: Boolean, toggle: () -> Unit, icon: @Composable (Color) -> Unit) {
    val haptics = LocalHapticFeedback.current
    Box(
        Modifier.size(CONTROL).clip(controlShape).background(if (on) Wain.primary else fieldFill)
            .toggleable(on, enabled = enabled, role = Role.Switch) { haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove); toggle() }
            .semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) { icon(if (on) Wain.onPrimary else Wain.secondary) }
}

/** The sidebar's New bot glyph, the desktop's `NewBotIcon`: a soft square with two eyes knocked out. */
@Composable
private fun NewBotGlyph(tint: Color, size: Dp) {
    Canvas(Modifier.size(size)) {
        val face = Path().apply { addRoundRect(RoundRect(1.75f, 2.25f, 14.25f, 13.75f, CornerRadius(5f))) }
        val eyes = Path().apply {
            addRoundRect(RoundRect(5.35f, 6f, 7.15f, 9.8f, CornerRadius(0.9f)))
            addRoundRect(RoundRect(8.85f, 6f, 10.65f, 9.8f, CornerRadius(0.9f)))
        }
        val glyph = Path().apply { op(face, eyes, PathOperation.Difference) }
        scale(this.size.width / 16f, pivot = Offset.Zero) { drawPath(glyph, tint) }
    }
}

/** A 36dp ×. */
@Composable
private fun CloseTarget(label: String, enabled: Boolean, onClick: () -> Unit) {
    Box(
        Modifier.size(36.dp).clip(CircleShape).clickable(enabled = enabled, onClick = onClick).semantics { contentDescription = label },
        contentAlignment = Alignment.Center,
    ) { Icon(Icons.Filled.Close, null, Modifier.size(18.dp), tint = Wain.secondary) }
}

@Composable
private fun KeyTile() {
    Box(
        Modifier.size(KEY_TILE).clip(RoundedCornerShape(Wain.Radius.sm)).background(Wain.raised),
        contentAlignment = Alignment.Center,
    ) { Icon(Icons.Filled.Key, null, Modifier.size(16.dp), tint = Wain.text) }
}

/** Why the agent asks, and the page to get it from. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ReasonLine(reason: String, url: String?) {
    val uri = LocalUriHandler.current
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        if (reason.isNotBlank()) Text(reason, style = Wain.Font.subhead.copy(color = Wain.secondary))
        url?.let { u ->
            // The system browser: the phone has no session browser for the agent to drive.
            Row(
                Modifier.clip(RoundedCornerShape(6.dp)).clickable { runCatching { uri.openUri(u) } },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Icon(Icons.AutoMirrored.Filled.OpenInNew, null, Modifier.size(14.dp), tint = Wain.text)
                Text(hostOf(u), Modifier.widthIn(max = 260.dp), style = Wain.Font.subhead, maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}

/**
 * The card's ⌄: every secret saved on the answering machine, the current pick ticked. Picking one
 * makes it the card's Use saved; nothing is sent until that is tapped. A search sits on top once
 * there are more than [SECRET_SEARCH_AFTER].
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SecretPicker(names: List<String>, pick: String, asked: String, machine: String, choose: (String) -> Unit, close: () -> Unit) {
    val haptics = LocalHapticFeedback.current
    val searchable = names.size > SECRET_SEARCH_AFTER
    var query by remember { mutableStateOf("") }
    val shown = matchSecrets(names, query)
    // Open full height where a search is, so the keyboard never sits over the list.
    ModalBottomSheet(close, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = searchable), containerColor = Wain.card) {
        Column(Modifier.imePadding().padding(horizontal = Wain.Space.l), verticalArrangement = Arrangement.spacedBy(Wain.Space.m)) {
            Column(Modifier.padding(horizontal = 4.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text("Use a saved secret", style = Wain.Font.headline)
                Text(
                    buildAnnotatedString {
                        append("Saved on $machine. The agent gets it as ")
                        withStyle(SpanStyle(fontFamily = FontFamily.Monospace)) { append(asked) }
                        append(".")
                    },
                    style = Wain.Font.footnote.copy(color = Wain.secondary),
                )
            }
            if (searchable) Row(
                Modifier.fillMaxWidth().height(CONTROL).clip(controlShape).background(Wain.raised).padding(horizontal = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(Icons.Outlined.Search, null, Modifier.size(18.dp), tint = Wain.tertiary)
                Box(Modifier.weight(1f)) {
                    if (query.isEmpty()) Text("Search secrets", style = Wain.Font.subhead.copy(color = Wain.tertiary), maxLines = 1)
                    BasicTextField(
                        query, { query = it }, Modifier.fillMaxWidth().semantics { contentDescription = "Search secrets" },
                        singleLine = true, textStyle = Wain.Font.subhead, cursorBrush = SolidColor(Wain.text),
                        keyboardOptions = KeyboardOptions(
                            capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, imeAction = ImeAction.Search,
                        ),
                        keyboardActions = KeyboardActions(onSearch = { shown.firstOrNull()?.let { choose(it); close() } }),
                    )
                }
            }
            Column(Modifier.verticalScroll(rememberScrollState()).padding(bottom = Wain.Space.xxl)) {
                if (shown.isEmpty()) Text("No saved secret matches.", Modifier.padding(horizontal = 4.dp, vertical = 8.dp), style = Wain.Font.subhead.copy(color = Wain.tertiary))
                else PickCard {
                    shown.forEachIndexed { i, n ->
                        if (i > 0) PickDivider()
                        Row(
                            Modifier.clickable {
                                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                choose(n)
                                close()
                            }.rowFrame(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Icon(Icons.Filled.Key, null, Modifier.size(16.dp), tint = Wain.tertiary)
                            Text(n, Modifier.weight(1f), style = Wain.Font.body.copy(fontFamily = FontFamily.Monospace), maxLines = 1, overflow = TextOverflow.Ellipsis)
                            if (n == pick) Icon(Icons.Filled.Check, "Picked", Modifier.size(18.dp), tint = Wain.text)
                        }
                    }
                }
            }
        }
    }
}

/**
 * What happens to a pasted value, as the server does it: a file deleted after a day unless saved,
 * and a relayed task always gets that day-long copy on its own machine. "Out of chat and logs" and
 * no more: the agent can read the file, so it could still print it.
 */
private fun lifeLine(keeps: Boolean, task: SecretTask?, some: Boolean = false): String {
    val out = "Kept out of chat and logs."
    if (task != null) return "$out On ${task.machine} for 24 hours."
    if (some) return "$out Unsaved ones deleted in 24 hours."
    return if (keeps) "$out Saved on this machine." else "$out Deleted in 24 hours."
}

/** The card's light button. Disabled, it keeps its strength and only stops answering. */
@Composable
internal fun FilledButton(
    label: Any,
    enabled: Boolean,
    modifier: Modifier = Modifier,
    shape: RoundedCornerShape = controlShape,
    icon: @Composable () -> Unit,
    onClick: () -> Unit,
) {
    Row(
        modifier.height(CONTROL).clip(shape).background(Wain.primary).clickable(enabled = enabled, onClick = onClick).padding(horizontal = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        // Centred where a modifier stretches it, as the grouped card's Share does on a phone.
        horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
    ) {
        icon()
        val style = Wain.Font.pill.copy(color = Wain.onPrimary)
        when (label) {
            is androidx.compose.ui.text.AnnotatedString -> Text(label, style = style, maxLines = 1, overflow = TextOverflow.Ellipsis)
            else -> Text(label.toString(), style = style, maxLines = 1)
        }
    }
}

/** A switch with its words, the row the whole tap target. */
@Composable
private fun SwitchLine(label: String, on: Boolean, enabled: Boolean, set: (Boolean) -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 44.dp).clip(RoundedCornerShape(Wain.Radius.sm)).clickable(enabled = enabled) { set(!on) },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(label, Modifier.weight(1f), style = Wain.Font.subhead.copy(color = Wain.secondary))
        PickSwitch(on, enabled = enabled, set = set)
    }
}

/** The server glyph and name for a task on another machine than the chat's. */
@Composable
internal fun MachineMark(machine: String) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(3.dp)) {
        Icon(Icons.Outlined.Dns, null, Modifier.size(12.dp), tint = Wain.tertiary)
        Text(machine, style = Wain.Font.footnote.copy(color = Wain.tertiary), maxLines = 1)
    }
}

/** Measures whole but takes `line` of height, centred on it, so a larger target rides a text line. */
internal fun Modifier.rideLine(line: Dp) = layout { measurable, constraints ->
    val p = measurable.measure(constraints.copy(minHeight = 0, maxHeight = androidx.compose.ui.unit.Constraints.Infinity))
    val h = line.roundToPx()
    layout(p.width, h) { p.place(0, (h - p.height) / 2) }
}

/** Draws `by` further toward the start and gives that room back, so what follows sits closer too. */
private fun Modifier.pullStart(by: Dp) = layout { measurable, constraints ->
    val p = measurable.measure(constraints)
    val pull = by.roundToPx()
    layout(p.width - pull, p.height) { p.placeRelative(-pull, 0) }
}

/** Centres a single-line text vertically inside a fixed height. */
private fun Modifier.wrapLine() = layout { measurable, constraints ->
    val p = measurable.measure(constraints.copy(minHeight = 0))
    val h = if (constraints.hasBoundedHeight) constraints.maxHeight else p.height
    layout(p.width, h) { p.place(0, (h - p.height) / 2) }
}

private fun hostOf(url: String): String = runCatching {
    val u = java.net.URI(url)
    val host = u.host ?: return@runCatching url
    host + (u.rawPath?.takeIf { it.isNotEmpty() && it != "/" } ?: "")
}.getOrDefault(url)

// Lines

/**
 * The task a relayed card answers, where the phone can reach it: the chat's server, or the shared
 * machine it runs on (MergeCardView's rule).
 */
fun Store.secretTaskKey(server: String, task: SecretTask): SessionKey? {
    val here = SessionKey(server, task.sessionId)
    if (items[here] != null) return here
    return servers.firstOrNull { it.via?.parent == server && (it.via.machine == task.machine || it.name == task.machine) }
        ?.let { SessionKey(it.id, task.sessionId) }
}

/** A relayed card's asker: the task on another machine. */
fun Store.secretTaskParty(server: String, task: SecretTask): SecretParty {
    val key = secretTaskKey(server, task)
    val title = key?.let { items[it]?.title }?.ifEmpty { null } ?: task.title.ifEmpty { "Task" }
    return SecretParty(task.sessionId, null, title, task.machine.ifEmpty { null }, key)
}

/** A hidden task's own card drawn in its bot's chat: the task, on the chat's machine. */
fun Store.secretSessionParty(key: SessionKey): SecretParty =
    SecretParty(key.id, null, items[key]?.title?.ifEmpty { null } ?: "Task", null, key)

/** The bot a task reports to, at any depth, on the task's own server. */
internal fun Store.botAbove(key: SessionKey): SecretParty? {
    var at = items[key]?.parentSessionId
    repeat(8) {
        val id = at ?: return null
        val k = SessionKey(key.server, id)
        bot(k)?.let { return SecretParty(it.id, it, it.name, null, k) }
        at = items[k]?.parentSessionId?.takeIf { it != id }
    }
    return null
}

/** A secret line in a task's chat: a closed card, or an ask its bot's chat answers. */
@Composable
fun SecretItemLine(item: Item.Secret) {
    val store = LocalStore.current
    val key = LocalCallSession.current
    item.notice?.let { return Text(it, style = lineStyle) }
    item.compacted?.let { return CompactionLine(it) }
    item.restart?.let { return RestartLine(it) }
    item.cloudLost?.let { return CloudLostLine(it) }
    item.signedIn?.let { return SignedInLine(it) }
    item.notify?.let { set ->
        if (key != null) NotifySetLine(key.server, set)
        return
    }
    item.login?.let { return LoginAnswerLine(it, key?.server) }
    item.askedSite?.let { return LoginAskedLine(it, key) }
    val answer = item.answer
    if (answer != null) {
        SecretAnswerLine(answer, key?.server)
        return
    }
    val name = item.askedName ?: return
    val bot = key?.let { store.botAbove(it) }
    SecretLine {
        Text("Asked", style = lineStyle)
        if (bot != null) PartyChip(bot) else Text("its bot", style = lineStyle)
        Text(nameWords("for ", name), style = lineStyle)
    }
}

/** "Saved NAME for 24 hours", "Used saved NAME", "Declined NAME", "Sent NAME to <task>": never the value or where it went. */
@Composable
fun SecretAnswerLine(answer: SecretAnswer, server: String?) {
    val store = LocalStore.current
    val party = answer.task?.let { t -> server?.let { store.secretTaskParty(it, t) } }
    SecretLine {
        val said = when {
            answer.outcome == "declined" -> nameWords("Declined ", answer.name, if (party != null) " for" else "")
            party != null -> nameWords("Sent ", answer.name, " to")
            answer.outcome == "used" -> nameWords("Used saved ", answer.name, if (answer.auto) " without asking" else "")
            else -> nameWords("Saved ", answer.name, if (answer.kept) " on this machine" else " for 24 hours")
        }
        Text(said, style = lineStyle)
        party?.let { PartyChip(it) }
    }
}

/** `152K`: the board's shorthand; the full counts ride the accessibility label. */
internal fun compactTokens(n: Long): String = when {
    n < 1_000 -> "$n"
    n < 1_000_000 -> {
        val v = n / 1_000.0
        if (v % 1.0 == 0.0) "${v.toLong()}K" else String.format("%.1fK", v)
    }
    else -> {
        val v = n / 1_000_000.0
        if (v % 1.0 == 0.0) "${v.toLong()}M" else String.format("%.1fM", v)
    }
}

/** A settled compaction (#515): why Wain compacted, and the counts where the harness reported both. */
@Composable
fun CompactionLine(compacted: Payload.ContextCompacted) {
    // A compaction that produced nothing (#532), in the harness's sentence.
    if (compacted.error != null) {
        Text(
            compacted.error,
            Modifier.semantics(mergeDescendants = true) { contentDescription = compacted.error },
            style = Wain.Font.footnote.copy(color = Wain.destructive),
        )
        return
    }
    val label = when (compacted.reason) {
        "idle" -> "Compacted while idle"
        "before_sending" -> "Compacted before sending"
        else -> "Compacted"
    }
    val counts = if (compacted.reason != null && compacted.preTokens != null && compacted.postTokens != null) {
        "${compactTokens(compacted.preTokens)} → ${compactTokens(compacted.postTokens)}"
    } else if (compacted.reason == null && (compacted.saved ?: 0) > 0) {
        "Saved ${compactTokens(compacted.saved!!)} tokens"
    } else null
    val spoken = if (compacted.reason != null && compacted.preTokens != null && compacted.postTokens != null) {
        val format = java.text.NumberFormat.getInstance(java.util.Locale.US)
        "$label. ${format.format(compacted.preTokens)} tokens to ${format.format(compacted.postTokens)} tokens."
    } else {
        label
    }
    Row(
        Modifier.semantics(mergeDescendants = true) { contentDescription = spoken },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(label, style = Wain.Font.footnote.copy(fontWeight = FontWeight.Medium, color = Wain.text))
        if (counts != null) {
            if (compacted.reason != null) {
                Text("·", style = Wain.Font.footnote.copy(color = Wain.secondary))
            }
            Text(counts, style = Wain.Font.footnote.copy(color = Wain.secondary))
        }
    }
}

/** A server restart's line (#165): a secret line's words with no glyph. Only a resume holds to one line. */
@Composable
fun RestartLine(cut: RestartCut) {
    val line = cut.line() ?: return
    val words = buildAnnotatedString {
        line.split("`").forEachIndexed { i, part ->
            if (i % 2 == 1) withStyle(SpanStyle(fontFamily = FontFamily.Monospace)) { append(part) } else append(part)
        }
    }
    val one = cut.outcome == "resumed"
    Text(words, style = lineStyle, maxLines = if (one) 1 else Int.MAX_VALUE, overflow = TextOverflow.Ellipsis)
}

internal val lineStyle get() = Wain.Font.subhead.copy(color = Wain.tertiary)

private fun nameWords(before: String, name: String, after: String = "") = buildAnnotatedString {
    append(before)
    withStyle(SpanStyle(fontFamily = FontFamily.Monospace)) { append(name) }
    append(after)
}

/** Opens on the card's own key, in the line's muted colour. */
@Composable
private fun SecretLine(content: @Composable RowScope.() -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Icon(Icons.Filled.Key, null, Modifier.size(15.dp), tint = Wain.tertiary)
        content()
    }
}

/** Shrinks to its line rather than push the line's words off it. */
@Composable
internal fun RowScope.PartyChip(party: SecretParty) {
    val open = LocalOpenSession.current
    Box(Modifier.weight(1f, fill = false)) {
        Chip(party.seed, party.bot, party.title, party.key?.takeIf { open != null }?.let { k -> { open!!(k) } })
    }
}
