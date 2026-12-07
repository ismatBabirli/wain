package com.wainhq.wain.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Cloud
import androidx.compose.material.icons.outlined.Cloud
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.wainhq.wain.model.CloudBots
import com.wainhq.wain.model.CloudOrg
import com.wainhq.wain.model.CloudState
import com.wainhq.wain.model.CloudText
import com.wainhq.wain.model.Blobatar
import com.wainhq.wain.model.Model
import com.wainhq.wain.model.Picks
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.store.AgentPick
import com.wainhq.wain.store.CloudBotStep
import com.wainhq.wain.store.botCloud
import com.wainhq.wain.store.cloudBotStepLine
import com.wainhq.wain.store.isCloudBot
import com.wainhq.wain.store.refreshCloud
import com.wainhq.wain.store.botSpaceNames
import com.wainhq.wain.store.botSpacesBlocked
import com.wainhq.wain.store.startCloudBot
import com.wainhq.wain.store.botChat
import com.wainhq.wain.wire.Bot
import com.wainhq.wain.wire.BotAvatar
import com.wainhq.wain.wire.SessionItem
import com.wainhq.wain.wire.arr
import com.wainhq.wain.wire.bool
import com.wainhq.wain.wire.decodeList
import com.wainhq.wain.wire.decodeOrNull
import com.wainhq.wain.wire.face
import com.wainhq.wain.wire.get
import com.wainhq.wain.wire.jsonOf
import com.wainhq.wain.wire.str
import kotlinx.coroutines.launch

/** One agent `agent_availability` lists. */
private data class Agent(val harness: String, val label: String, val available: Boolean)

/** `usableModel`: the pick where the list has it, else the agent's default, else the list's first. */
private fun usableModel(models: List<Model>, picked: String, harness: String): String {
    if (models.isEmpty() || models.any { it.id == picked }) return picked
    val fallback = Picks.defaultModel[harness].orEmpty()
    if (fallback.isEmpty()) return ""
    return if (models.any { it.id == fallback }) fallback else models[0].id
}

/**
 * The desktop's New bot / Edit bot dialog, iOS's `BotSheet`: a face, a name, a shape and a colour,
 * with the agent and model it runs on. A new bot also picks its machine and starts its chat on
 * them, the bot speaking first. Editing says where it runs; its agent and model go with the chat's
 * next message, another agent moving the chat to a new session. With no new-task dock to borrow
 * them from, a new bot's effort is picked here too.
 */
@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun BotSheet(editing: Pair<String, Bot>?, close: () -> Unit, started: (SessionKey) -> Unit = {}) {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    val haptics = LocalHapticFeedback.current
    // Cloud machines are never picked as a machine: Cloud is its own choice.
    val connected = store.live.filter { store.serverState[it.id] == ConnState.Connected && it.cloud == null }
    val chatOf = editing?.let { (s, b) -> store.botChat(s, b).lastOrNull() }

    var space by remember { mutableStateOf<String?>(null) }
    var name by remember { mutableStateOf(editing?.second?.name ?: "") }
    var avatar by remember { mutableStateOf(editing?.second?.face ?: Blobatar.defaultAvatar) }
    var server by remember { mutableStateOf(editing?.first ?: connected.firstOrNull()?.id) }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    /** A bot made whose chat failed to start: a retry starts that one, never a second bot. */
    var made by remember { mutableStateOf<Bot?>(null) }
    // An edit opens on the chat's pick: one waiting for its next message, else what it runs on.
    val opening = chatOf?.let { store.botState.unsent[it] ?: store.items[it]?.let { i -> AgentPick(i.harness, i.model) } }
    var harness by remember { mutableStateOf(opening?.harness ?: "claude_code") }
    var modelId by remember { mutableStateOf(opening?.model ?: Picks.defaultModel["claude_code"].orEmpty()) }
    var effort by remember { mutableStateOf<String?>(null) }
    var agents by remember { mutableStateOf(emptyList<Agent>()) }
    var models by remember { mutableStateOf(emptyList<Model>()) }
    var allModels by remember { mutableStateOf(false) }
    // A bot on its own Cloud machine (#258): offered only where the account's server says bots on Cloud exist.
    LaunchedEffect(Unit) { if (editing == null) store.refreshCloud(null) }
    val cloudState = if (editing == null) store.botCloud else null
    var onCloud by remember { mutableStateOf(false) }
    var cloudOrgId by remember { mutableStateOf<String?>(null) }
    var cloudSize by remember { mutableStateOf<String?>(null) }
    var step by remember { mutableStateOf<CloudBotStep?>(null) }
    val cloudOrg = cloudState?.let { st -> st.orgs.orEmpty().firstOrNull { it.id == cloudOrgId } ?: CloudBots.payer(st) }
    val size = cloudSize ?: cloudState?.let { st -> cloudOrg?.let { CloudBots.startSize(st, it) } }
    val cloudPicked = onCloud && cloudState != null
    // On Cloud the agents and models are read from the account's server: the machine isn't there yet.
    val target = if (cloudPicked) store.cloud.server else server

    // The agents up on the bot's machine, then the picked one's models, each read checked against the pick it was for.
    LaunchedEffect(target, cloudPicked) {
        target ?: return@LaunchedEffect
        agents = runCatching { store.call(target, "agent_availability").arr }.getOrDefault(emptyList()).mapNotNull {
            val h = it["harness"].str ?: return@mapNotNull null
            // A Cloud machine carries both, whatever this one has installed.
            if (cloudPicked) Agent(h, it["label"].str ?: "", true).takeIf { h in cloudAgents }
            else Agent(h, it["label"].str ?: "", it["available"].bool ?: false)
        }
        if (agents.none { it.harness == harness && it.available }) agents.firstOrNull { it.available }?.let { harness = it.harness; modelId = "" }
    }
    LaunchedEffect(target, cloudPicked, harness) {
        target ?: return@LaunchedEffect
        val read = runCatching { decodeList<Model>(store.call(target, "list_models", jsonOf("harness" to harness))) }.getOrDefault(emptyList())
        models = read
        modelId = usableModel(read, modelId.ifEmpty { Picks.defaultModel[harness].orEmpty() }, harness)
    }

    suspend fun submit() {
        val trimmed = name.trim()
        val at = target ?: return
        if (trimmed.isEmpty() || busy) return
        busy = true
        error = null
        try {
            val face = jsonOf("shape" to avatar.shape, "hue" to avatar.hue)
            val org = cloudOrg
            if (editing == null && cloudPicked && org != null && size != null) {
                val model = models.firstOrNull { it.id == modelId }
                val onIt = store.startCloudBot(trimmed, avatar, org.id, size, space = space, chat = arrayOf(
                    "harness" to harness, "model" to modelId, "effort" to model?.let { Picks.usableEffort(it, effort) },
                    "permissionMode" to Picks.stanceFor(harness, "auto"), "fast" to false, "device" to "android",
                )) { step = it }
                if (store.connection(onIt.server)?.welcome?.isApp != true) com.wainhq.wain.store.Analytics.botCreated(null, harness)
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                close()
                onIt.chat?.let { started(SessionKey(onIt.server, it.sessionId)) }
            } else if (editing != null) {
                store.call(at, "edit_bot", jsonOf("id" to editing.second.id, "name" to trimmed, "avatar" to face))
                val item = chatOf?.let { store.items[it] }
                if (chatOf != null && item != null) {
                    val pick = AgentPick(harness, modelId)
                    if (pick == AgentPick(item.harness, item.model)) store.botState.unsent.remove(chatOf) else store.botState.unsent[chatOf] = pick
                }
                store.loadBots(at)
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                close()
            } else {
                var bot = made ?: create(store, at, trimmed, face, space).also { made = it }
                // A retry carries what was changed since onto the bot made.
                if (bot.name != trimmed || bot.face != avatar) {
                    bot = decodeOrNull<Bot>(store.call(at, "edit_bot", jsonOf("id" to bot.id, "name" to trimmed, "avatar" to face))) ?: bot
                    made = bot
                }
                // A start whose reply was lost may have opened the chat anyway: open that one, never a second.
                store.loadBots(at)
                val open = store.botChat(at, bot).lastOrNull()
                val key = open ?: run {
                    val model = models.firstOrNull { it.id == modelId }
                    val chat = decodeOrNull<SessionItem>(store.call(at, "start_bot", jsonOf(
                        "id" to bot.id, "harness" to harness, "model" to modelId,
                        "effort" to model?.let { Picks.usableEffort(it, effort) },
                        "permissionMode" to Picks.stanceFor(harness, "auto"), "fast" to false, "device" to "android",
                    ))) ?: throw com.wainhq.wain.wire.WainError("The bot's chat didn't start.")
                    store.created(at, chat)
                    // A `wain-serve` has no key to count it with; the Mac's own server counts what it makes.
                    if (store.connection(at)?.welcome?.isApp != true) com.wainhq.wain.store.Analytics.botCreated(null, harness)
                    SessionKey(at, chat.sessionId)
                }
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                close()
                started(key)
            }
        } catch (e: Exception) {
            error = e.message ?: "Couldn't save the bot."
        } finally {
            busy = false
            step = null
        }
    }

    ModalBottomSheet({ if (!busy) close() }, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Wain.card) {
        Column(Modifier.imePadding()) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("Cancel", Modifier.clip(CircleShape).clickable(enabled = !busy, onClick = close).padding(12.dp), style = Wain.Font.body.copy(color = Wain.secondary))
                Text(if (editing == null) "New bot" else "Edit bot", Modifier.weight(1f), style = Wain.Font.headline, textAlign = TextAlign.Center)
                val payable = !cloudPicked || (cloudOrg != null && CloudBots.refusal(cloudOrg) == null && size != null)
                val ready = name.isNotBlank() && !busy && target != null && harness.isNotEmpty() && payable
                Box(Modifier.clip(CircleShape).clickable(enabled = ready) { scope.launch { submit() } }.padding(12.dp)) {
                    if (busy) CircularProgressIndicator(Modifier.size(18.dp), color = Wain.text, strokeWidth = 2.dp)
                    else Text(if (editing == null) "Create" else "Save", style = Wain.Font.pill.copy(color = if (ready) Wain.text else Wain.tertiary))
                }
            }
            Column(
                Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 16.dp).padding(top = 8.dp, bottom = 32.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(24.dp),
            ) {
                // A fixed seed, so the faces differ by shape and colour alone, as on the desktop.
                BotFace("new-bot", avatar, 96.dp)
                Box(Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.lg)).background(Wain.raised).padding(vertical = 12.dp, horizontal = 16.dp), contentAlignment = Alignment.Center) {
                    if (name.isEmpty()) Text("Name your bot", style = Wain.Font.headline.copy(color = Wain.tertiary))
                    BasicTextField(
                        name, { name = it }, Modifier.fillMaxWidth().semantics { contentDescription = "Bot name" },
                        textStyle = Wain.Font.headline.copy(textAlign = TextAlign.Center), singleLine = true,
                        cursorBrush = SolidColor(Wain.text), keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                    )
                }
                FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly, verticalArrangement = Arrangement.spacedBy(8.dp), maxItemsInEachRow = 5) {
                    for ((shape, _) in Blobatar.shapes) {
                        val on = avatar.shape == shape
                        Box(
                            Modifier.size(52.dp).clip(CircleShape).border(2.dp, Wain.text.copy(alpha = if (on) 0.6f else 0f), CircleShape)
                                .clickable { avatar = BotAvatar(shape, avatar.hue) }.semantics { contentDescription = shape; selected = on },
                            contentAlignment = Alignment.Center,
                        ) { BotFace("new-bot", BotAvatar(shape, avatar.hue), 36.dp) }
                    }
                }
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    for ((label, hue) in Blobatar.hues) {
                        val on = avatar.hue == hue
                        Box(
                            Modifier.size(34.dp).clip(CircleShape).border(2.dp, Wain.text.copy(alpha = if (on) 0.7f else 0f), CircleShape).padding(3.dp)
                                .clip(CircleShape).background(Color(Blobatar.swatch(hue))).clickable { avatar = BotAvatar(avatar.shape, hue) }
                                .semantics { contentDescription = label; selected = on },
                        )
                    }
                }
                val up = agents.filter { it.available }
                if (up.isNotEmpty()) BotPickRow("Agent") {
                    for (a in up) BotPickChip(a.label.ifEmpty { Picks.agentLabels[a.harness] ?: a.harness }, a.harness == harness) {
                        if (a.harness != harness) { harness = a.harness; modelId = ""; models = emptyList() }
                    }
                }
                val shown = if (allModels) models else models.filter { it.secondary != true || it.id == modelId }
                BotPickRow("Model", note = pickNote(editing, chatOf, harness, modelId)) {
                    if (Picks.defaultModel[harness] == "") BotPickChip("Default", modelId.isEmpty()) { modelId = "" }
                    for (m in shown) BotPickChip(m.label, m.id == modelId) { modelId = m.id; effort = null }
                    if (!allModels && models.any { it.secondary == true }) BotPickChip("More models", false) { allModels = true }
                }
                // A new bot's chat starts at this effort; an edit's is the reply dock's to change.
                val model = models.firstOrNull { it.id == modelId }
                if (editing == null && model != null && model.efforts.isNotEmpty()) BotPickRow("Effort") {
                    val current = Picks.usableEffort(model, effort)
                    for (e in model.efforts) BotPickChip(Picks.effortLabels[e] ?: e, e == current) { effort = e }
                }
                val editingCloud = editing != null && store.isCloudBot(editing.first)
                BotWhere(
                    machines = connected.map { it.id to it.name },
                    picked = server, machine = if (editingCloud) null else server?.let { store.name(it) },
                    pickable = editing == null && made == null && !busy && (connected.size > 1 || cloudState != null),
                    cloud = cloudState, onCloud = cloudPicked || editingCloud, org = cloudOrg, size = size,
                    pickMachine = { server = it; onCloud = false },
                    pickCloud = { onCloud = true },
                    pickOrg = { cloudOrgId = it.id; cloudSize = null },
                    pickSize = { cloudSize = it },
                )
                if (editing == null && made == null && !busy && store.botSpaceNames.isNotEmpty()) {
                    val choices = if (cloudPicked || target?.let { store.botSpacesBlocked(it) } == null) store.botSpaceNames else emptyList()
                    BotSpacePicker(choices, space, "No space") { space = it }
                }
                step?.let { Text(cloudBotStepLine(it, name.trim(), harness), style = Wain.Font.footnote.copy(color = Wain.secondary), textAlign = TextAlign.Center) }
                error?.let { Text(sentence(it), style = Wain.Font.subhead.copy(color = Wain.destructive), textAlign = TextAlign.Center) }
            }
        }
    }
}

/** The agents a bot on Cloud can run on. */
private val cloudAgents = setOf("claude_code", "codex")

/**
 * Where a new bot runs, under the form: Runs on, and with Cloud picked its Organization and Size,
 * three inline menus as the board draws them; at the largest text, labelled rows stacked full width.
 * `machine` null with `onCloud` says Cloud on an edit, which moves nothing.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun BotWhere(
    machines: List<Pair<String, String>>, picked: String?, machine: String?, pickable: Boolean,
    cloud: CloudState?, onCloud: Boolean, org: CloudOrg?, size: String?,
    pickMachine: (String) -> Unit, pickCloud: () -> Unit, pickOrg: (CloudOrg) -> Unit, pickSize: (String) -> Unit,
) {
    val large = LocalDensity.current.fontScale >= 1.5f
    val payer = cloud?.let { CloudBots.payer(it) }
    val cloudLine = cloud?.orgs.orEmpty().firstOrNull()?.let { CloudBots.refusal(it) }
    val pickers: @Composable () -> Unit = {
        BotWherePicker("Runs on", if (onCloud) "Cloud" else machine ?: "No server connected", large, pickable,
            lead = { side -> Icon(if (onCloud) (if (large) Icons.Outlined.Cloud else Icons.Filled.Cloud) else Icons.Outlined.Dns, null, Modifier.size(side), tint = if (onCloud) Wain.text else Wain.secondary) },
        ) { done ->
            for ((id, name) in machines) DropdownMenuItem(
                { Text(name, style = Wain.Font.body) }, { pickMachine(id); done() },
                leadingIcon = { Icon(Icons.Outlined.Dns, null, Modifier.size(20.dp), tint = Wain.secondary) },
                trailingIcon = { if (!onCloud && id == picked) Icon(Icons.Filled.Check, null, Modifier.size(18.dp), tint = Wain.text) },
            )
            if (cloud != null) {
                if (machines.isNotEmpty()) HorizontalDivider(color = Wain.hairline)
                // Greyed with why where no org can pay for one.
                MenuChoice("Cloud", if (payer == null) cloudLine else null, enabled = payer != null, chosen = onCloud,
                    lead = { Icon(Icons.Outlined.Cloud, null, Modifier.size(20.dp), tint = if (payer != null) Wain.secondary else Wain.tertiary) }) { pickCloud(); done() }
            }
        }
        if (onCloud && cloud != null && org != null) {
            BotWherePicker("Organization", org.name, large, true, lead = { side -> OrgBadge(org.id, org.name, side + 2.dp) }) { done ->
                for (o in cloud.orgs.orEmpty()) {
                    val why = CloudBots.refusal(o)
                    MenuChoice(o.name, why, enabled = why == null, chosen = o.id == org.id, lead = { OrgBadge(o.id, o.name, 22.dp) }) { pickOrg(o); done() }
                }
            }
            val sizes = cloud.sizes.orEmpty()
            BotWherePicker("Size", CloudText.sizeName(size, sizes).orEmpty(), large, true) { done ->
                for (sz in sizes) {
                    val why = org.blocked?.get(sz.id)
                    MenuChoice(sz.name, why, enabled = why == null, chosen = sz.id == size) { pickSize(sz.id); done() }
                }
            }
        }
    }
    if (large) Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(16.dp)) { pickers() }
    else FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(20.dp, Alignment.CenterHorizontally), verticalArrangement = Arrangement.spacedBy(12.dp)) { pickers() }
}

/** One of New bot's where-menus: its label over its pick, or at the largest text a labelled full-width row. TalkBack reads "Size, 4 vCPU · 8 GB". */
@Composable
private fun BotWherePicker(
    label: String, value: String, large: Boolean, enabled: Boolean,
    lead: (@Composable (Dp) -> Unit)? = null, menu: @Composable ColumnScope.(done: () -> Unit) -> Unit,
) {
    var open by remember { mutableStateOf(false) }
    val reads = Modifier.semantics(mergeDescendants = true) {
        contentDescription = "$label, $value"
        role = Role.Button
        if (!enabled) disabled()
    }
    if (large) Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Text(label, Modifier.padding(horizontal = 4.dp).clearAndSetSemantics {}, style = Wain.Font.footnote.copy(color = Wain.secondary))
        Box {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 64.dp).clip(RoundedCornerShape(Wain.Radius.xl)).background(Wain.page)
                    .border(1.dp, Wain.hairline, RoundedCornerShape(Wain.Radius.xl)).clickable(enabled = enabled) { open = true }
                    .then(reads).padding(horizontal = 16.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                lead?.invoke(28.dp)
                Text(value, Modifier.weight(1f), style = Wain.Font.subhead.copy(fontFeatureSettings = "tnum"))
                if (enabled) Glyph24(28.dp) { strokeGlyph("m7 10 5 5 5-5", Wain.secondary, 2f) }
            }
            DropdownMenu(open, { open = false }, containerColor = Wain.raised) { menu { open = false } }
        }
    } else Box {
        Column(
            Modifier.clip(RoundedCornerShape(Wain.Radius.sm)).clickable(enabled = enabled) { open = true }.then(reads).padding(horizontal = 4.dp, vertical = 2.dp),
            horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(label, style = Wain.Font.footnote.copy(color = Wain.secondary, lineHeight = 17.sp))
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                lead?.invoke(14.dp)
                Text(value, style = Wain.Font.subhead.copy(lineHeight = 19.sp, fontFeatureSettings = "tnum"))
                if (enabled) Glyph24(14.dp) { strokeGlyph("m7 10 5 5 5-5", Wain.secondary, 1.8f) }
            }
        }
        DropdownMenu(open, { open = false }, containerColor = Wain.raised) { menu { open = false } }
    }
}

/** A menu row with the line saying why it's greyed, and a check on the one picked. */
@Composable
fun MenuChoice(label: String, line: String?, enabled: Boolean, chosen: Boolean, lead: (@Composable () -> Unit)? = null, pick: () -> Unit) {
    DropdownMenuItem(
        {
            Column(Modifier.padding(vertical = if (line != null) 6.dp else 0.dp)) {
                Text(label, style = Wain.Font.body.copy(color = if (enabled) Wain.text else Wain.tertiary))
                line?.let { Text(it, style = Wain.Font.footnote.copy(color = Wain.tertiary)) }
            }
        },
        pick, enabled = enabled, leadingIcon = lead,
        trailingIcon = { if (chosen) Icon(Icons.Filled.Check, null, Modifier.size(18.dp), tint = Wain.text) },
    )
}

/** When an edit's pick lands: with the next message, another agent moving the chat. */
@Composable
private fun pickNote(editing: Pair<String, Bot>?, chat: SessionKey?, harness: String, model: String): String? {
    val item = chat?.let { LocalStore.current.items[it] } ?: return null
    editing ?: return null
    if (harness != item.harness) return "Your next message goes to ${Picks.agentLabels[harness] ?: harness}."
    return if (model != item.model) "Goes with your next message." else null
}

/**
 * `create_bot`, and where it fails, the bot of this name that appeared during the call: one a lost
 * reply made. A bot there before is a refused name, never adopted.
 */
private suspend fun create(store: com.wainhq.wain.store.Store, at: String, name: String, face: kotlinx.serialization.json.JsonObject, space: String?): Bot {
    if (space != null) store.botSpacesBlocked(at)?.let { throw com.wainhq.wain.wire.WainError(it) }
    val before = decodeList<Bot>(store.call(at, "list_bots")).map { it.id }.toSet()
    return try {
        decodeOrNull<Bot>(store.call(at, "create_bot", jsonOf("name" to name, "avatar" to face, "space" to space))) ?: throw com.wainhq.wain.wire.WainError("The bot wasn't made.")
    } catch (e: Exception) {
        decodeList<Bot>(runCatching { store.call(at, "list_bots") }.getOrNull()).firstOrNull {
            it.id !in before && it.name.equals(name, ignoreCase = true) && store.botChat(at, it).isEmpty()
        } ?: throw e
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun BotPickRow(title: String, note: String? = null, chips: @Composable () -> Unit) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(title, style = Wain.Font.footnote.copy(color = Wain.tertiary))
        // Wraps at the largest text, as the 200% board draws it.
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) { chips() }
        note?.let { Text(it, style = Wain.Font.footnote.copy(color = Wain.tertiary)) }
    }
}

@Composable
private fun BotPickChip(label: String, picked: Boolean, onClick: () -> Unit) {
    Text(
        label,
        Modifier.clip(CircleShape).background(if (picked) Wain.primary else Wain.tile).clickable(onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 8.dp).semantics { selected = picked },
        style = Wain.Font.pill.copy(color = if (picked) Wain.onPrimary else Wain.text),
    )
}
