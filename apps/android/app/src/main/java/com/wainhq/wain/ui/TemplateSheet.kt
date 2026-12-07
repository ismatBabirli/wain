package com.wainhq.wain.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.Cloud
import androidx.compose.material.icons.outlined.Dns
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.wainhq.wain.model.CloudBots
import com.wainhq.wain.model.CloudOrg
import com.wainhq.wain.model.CloudState
import com.wainhq.wain.model.CloudText
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.store.CloudBotStep
import com.wainhq.wain.store.botCloud
import com.wainhq.wain.store.cloudBotStepLine
import com.wainhq.wain.store.refreshCloud
import com.wainhq.wain.store.botSpaceNames
import com.wainhq.wain.store.botSpacesBlocked
import com.wainhq.wain.store.startCloudBot
import com.wainhq.wain.store.Analytics
import com.wainhq.wain.store.Store
import com.wainhq.wain.store.allBots
import com.wainhq.wain.store.botChat
import com.wainhq.wain.wire.Bot
import com.wainhq.wain.wire.BotAvatar
import com.wainhq.wain.wire.WainError
import com.wainhq.wain.wire.decodeList
import com.wainhq.wain.wire.decodeOrNull
import com.wainhq.wain.wire.jsonOf
import com.wainhq.wain.wire.parseDate
import kotlinx.coroutines.launch

/**
 * A card on New bot's sheet (#202): the desktop's `BOT_TEMPLATES` (botTemplates.ts), in its order
 * and words. The bot itself is made from the server's own copy (`templates.rs`).
 */
data class BotTemplate(val id: String, val name: String, val blurb: String, val avatar: BotAvatar)

val botTemplates = listOf(
    BotTemplate("designer", "Designer", "Map flows, review designs, and refine prototypes.", BotAvatar("round", 80.0)),
    BotTemplate("senior-software-engineer", "Senior Software Engineer", "Investigate bugs, test fixes, and review code.", BotAvatar("boxy", 295.0)),
    BotTemplate("product-manager", "Product Manager", "Set priorities, draft specs, and synthesize feedback.", BotAvatar("organic", 145.0)),
)

/**
 * Where Add makes a bot: the machine of the bot made last, on any device, while it is connected;
 * else the first one connected. Wain Bot is left out, since every Mac makes its own.
 */
fun templateMachine(bots: List<Pair<String, Bot>>, connected: List<String>): String? {
    val newest = bots.filter { it.second.welcome == null }.maxByOrNull { parseDate(it.second.created) ?: Long.MIN_VALUE }
    return newest?.first?.takeIf { it in connected } ?: connected.firstOrNull()
}

/** Why Add cannot make a bot on `server`, or null where it can. One from before templates would answer `unknown command`. */
fun Store.templatesBlocked(server: String?): String? {
    server ?: return "Connect a machine to add a bot"
    return if (connection(server)?.welcome?.botTemplates == null) "${name(server)} needs a Wain update to add template bots." else null
}

/**
 * New bot (#202): the three templates, each made at once by Add on the machine named above them,
 * and Start from scratch, the blank-bot form. `added` opens the bot made.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TemplateSheet(close: () -> Unit, scratch: () -> Unit, machines: () -> Unit, added: (String, Bot) -> Unit) {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    val haptics = LocalHapticFeedback.current
    val connected = store.live.filter { store.serverState[it.id] == ConnState.Connected && it.cloud == null }
    var picked by remember { mutableStateOf<String?>(null) }
    // A bot on its own Cloud machine (#258), where the account's server offers one.
    LaunchedEffect(Unit) { store.refreshCloud(null) }
    val cloudState = store.botCloud
    var onCloud by remember { mutableStateOf(false) }
    var cloudOrgId by remember { mutableStateOf<String?>(null) }
    var cloudSize by remember { mutableStateOf<String?>(null) }
    var step by remember { mutableStateOf<CloudBotStep?>(null) }
    val cloudOrg = cloudState?.let { st -> st.orgs.orEmpty().firstOrNull { it.id == cloudOrgId } ?: CloudBots.payer(st) }
    val size = cloudSize ?: cloudState?.let { st -> cloudOrg?.let { CloudBots.startSize(st, it) } }
    val cloudPick = if (onCloud && cloudState != null && cloudOrg != null && size != null && CloudBots.refusal(cloudOrg) == null) cloudOrg to size else null
    // The template whose Add is out, which holds every other control.
    var adding by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var space by remember { mutableStateOf<String?>(null) }
    var menu by remember { mutableStateOf(false) }
    val target = connected.firstOrNull { it.id == picked }?.id ?: templateMachine(store.allBots, connected.map { it.id })
    val blocked = if (cloudPick != null) null else store.templatesBlocked(target)
    // Android's two largest font sizes: Add drops under the line so neither is cut.
    val large = LocalDensity.current.fontScale >= 1.5f

    fun add(t: BotTemplate) {
        val at = target
        if (adding != null || blocked != null || (at == null && cloudPick == null)) return
        adding = t.id
        error = null
        scope.launch {
            try {
                cloudPick?.let { (org, sz) ->
                    val made = store.startCloudBot(t.name, t.avatar, org.id, sz, template = t.id, space = space) { step = it }
                    val bot = store.bots[made.server]?.firstOrNull { it.id == made.bot.id } ?: made.bot
                    if (store.connection(made.server)?.welcome?.isApp != true) Analytics.botCreated(t.id)
                    haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                    added(made.server, bot)
                    return@launch
                }
                at ?: return@launch
                val made = make(store, at, t, space)
                store.loadBots(at)
                // The listed copy: only `list_bots` words the greeting the chat opens on.
                val bot = store.bots[at]?.firstOrNull { it.id == made.id } ?: made
                // A `wain-serve` has no key to count it with; the Mac's own server counts what it makes.
                if (store.connection(at)?.welcome?.isApp != true) Analytics.botCreated(t.id)
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                added(at, bot)
            } catch (e: Exception) {
                error = e.message ?: "Couldn't add the bot."
            } finally {
                adding = null
                step = null
            }
        }
    }

    ModalBottomSheet({ if (adding == null) close() }, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Wain.card) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(bottom = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(Modifier.fillMaxWidth().defaultMinSize(minHeight = 52.dp).padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                Text("New bot", Modifier.weight(1f).semantics { heading() },
                    style = Wain.Font.title.copy(fontSize = 22.sp, lineHeight = 28.sp, fontWeight = FontWeight.Medium))
                Box(
                    Modifier.size(48.dp).clip(CircleShape).clickable(enabled = adding == null, onClickLabel = "Close", onClick = close)
                        .semantics { contentDescription = "Close" },
                    contentAlignment = Alignment.Center,
                ) { Glyph24(22.dp) { strokeGlyph("m6 6 12 12M18 6 6 18", Wain.secondary, 1.75f) } }
            }
            Machine(
                connected.map { it.id to it.name }, target, blocked, switchable = (connected.size > 1 || cloudState != null) && adding == null,
                menu, { menu = it }, { picked = it; onCloud = false }, machines,
                cloud = cloudState, onCloud = onCloud && cloudState != null, org = cloudOrg, size = size,
                pickCloud = { onCloud = true }, pickOrg = { cloudOrgId = it.id; cloudSize = null }, pickSize = { cloudSize = it },
            )
            if (adding == null && store.botSpaceNames.isNotEmpty()) {
                val choices = if (cloudPick != null || target?.let { store.botSpacesBlocked(it) } == null) store.botSpaceNames else emptyList()
                BotSpacePicker(choices, space, "No space") { space = it }
            }
            step?.let { s -> adding?.let { id -> botTemplates.firstOrNull { it.id == id } }?.let { t ->
                Text(cloudBotStepLine(s, t.name, null), Modifier.padding(horizontal = 20.dp),
                    style = Wain.Font.footnote.copy(color = Wain.secondary))
            } }
            Column(Modifier.padding(horizontal = 16.dp)) {
                for ((i, t) in botTemplates.withIndex()) {
                    TemplateRow(t, large, adding, ready = adding == null && blocked == null) { add(t) }
                    if (i < botTemplates.lastIndex) HorizontalDivider(color = Wain.hairline)
                }
            }
            error?.let {
                Text(sentence(it), Modifier.padding(horizontal = 20.dp), style = Wain.Font.footnote.copy(color = Wain.destructive))
            }
            val free = target != null && adding == null
            Box(
                Modifier.fillMaxWidth().defaultMinSize(minHeight = 48.dp).clickable(enabled = free, onClick = scratch),
                contentAlignment = Alignment.Center,
            ) {
                Text("Start from scratch", style = Wain.Font.subhead.copy(lineHeight = 22.sp, fontWeight = FontWeight.SemiBold,
                    color = if (free) Wain.text else Wain.tertiary))
            }
        }
    }
}

/** The machine Add makes the bot on: a menu while two or more are up, else said, with why Add is off where it is. */
@Composable
private fun Machine(
    machines: List<Pair<String, String>>, target: String?, blocked: String?, switchable: Boolean,
    menu: Boolean, openMenu: (Boolean) -> Unit, pick: (String) -> Unit, openMachines: () -> Unit,
    cloud: CloudState? = null, onCloud: Boolean = false, org: CloudOrg? = null, size: String? = null,
    pickCloud: () -> Unit = {}, pickOrg: (CloudOrg) -> Unit = {}, pickSize: (String) -> Unit = {},
) {
    val store = LocalStore.current
    val sizes = cloud?.sizes.orEmpty()
    val line = when {
        onCloud -> listOfNotNull("On Cloud", org?.name, CloudText.sizeName(size, sizes)).joinToString(" · ")
        else -> blocked ?: "On ${target?.let { store.name(it) }.orEmpty()}"
    }
    val payer = cloud?.let { CloudBots.payer(it) }
    // The menu spans the row it opens from.
    var width by remember { mutableStateOf(0.dp) }
    val density = LocalDensity.current
    Column(Modifier.padding(horizontal = 16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Box {
            Row(
                Modifier.fillMaxWidth().onSizeChanged { width = with(density) { it.width.toDp() } }
                    .defaultMinSize(minHeight = 48.dp).clip(RoundedCornerShape(Wain.Radius.lg)).background(Wain.raised)
                    .clickable(enabled = switchable, onClickLabel = "Change machine") { openMenu(true) }
                    .padding(horizontal = 12.dp, vertical = 4.dp)
                    .semantics(mergeDescendants = true) { contentDescription = if (switchable) "Machine, $line" else line },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Icon(if (onCloud) Icons.Outlined.Cloud else Icons.Outlined.Dns, null, Modifier.size(20.dp), tint = Wain.secondary)
                Text(line, Modifier.weight(1f), style = Wain.Font.footnote.copy(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium))
                if (switchable) Glyph24(18.dp) { strokeGlyph("m7 10 5 5 5-5", Wain.text, 1.75f) }
            }
            DropdownMenu(menu, { openMenu(false) }, Modifier.width(width), containerColor = Wain.raised) {
                for ((id, name) in machines) DropdownMenuItem(
                    { Text(name, style = Wain.Font.subhead) },
                    onClick = { pick(id); openMenu(false) },
                    trailingIcon = { if (!onCloud && id == target) Glyph24(18.dp) { checkGlyph(Wain.text, 2f) } },
                )
                if (cloud != null) {
                    HorizontalDivider(color = Wain.hairline)
                    MenuChoice("Cloud", cloud.orgs.orEmpty().firstOrNull()?.let { CloudBots.refusal(it) }.takeIf { payer == null }, enabled = payer != null, chosen = onCloud,
                        lead = { Icon(Icons.Outlined.Cloud, null, Modifier.size(20.dp), tint = if (payer != null) Wain.secondary else Wain.tertiary) }) { pickCloud() }
                    // Its organization and size, once Cloud is picked.
                    if (onCloud && org != null) {
                        HorizontalDivider(color = Wain.hairline)
                        for (o in cloud.orgs.orEmpty()) {
                            val why = CloudBots.refusal(o)
                            MenuChoice(o.name, why, enabled = why == null, chosen = o.id == org.id, lead = { OrgBadge(o.id, o.name, 22.dp) }) { pickOrg(o) }
                        }
                        HorizontalDivider(color = Wain.hairline)
                        for (sz in sizes) {
                            val why = org.blocked?.get(sz.id)
                            MenuChoice(sz.name, why, enabled = why == null, chosen = sz.id == size) { pickSize(sz.id); openMenu(false) }
                        }
                    }
                }
            }
        }
        if (target == null && !onCloud) {
            Text(
                "Open Machines",
                Modifier.clip(RoundedCornerShape(Wain.Radius.md)).background(Wain.raised).clickable(onClick = openMachines)
                    .defaultMinSize(minHeight = 44.dp).padding(horizontal = 12.dp, vertical = 12.dp),
                style = Wain.Font.footnote.copy(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold),
            )
        }
    }
}

/** A template's card: its face, name and line, and Add. TalkBack reads it as one item, Add its named action. */
@Composable
private fun TemplateRow(t: BotTemplate, large: Boolean, adding: String?, ready: Boolean, add: () -> Unit) {
    val mine = adding == t.id
    val label = "Add ${t.name}"
    val reads = Modifier.clearAndSetSemantics {
        contentDescription = "${t.name}. ${t.blurb}"
        role = Role.Button
        if (mine) stateDescription = "Adding"
        if (!ready) disabled()
        onClick(label) { add(); true }
        customActions = listOf(CustomAccessibilityAction(label) { add(); true })
    }
    val button: @Composable () -> Unit = {
        Box(
            Modifier.defaultMinSize(minWidth = 54.dp, minHeight = 48.dp).clip(RoundedCornerShape(Wain.Radius.xl)).background(Wain.raised)
                .clickable(enabled = ready, onClick = add).padding(horizontal = 12.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(if (mine) "Adding…" else "Add", style = Wain.Font.footnote.copy(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold,
                color = if (ready || mine) Wain.text else Wain.tertiary))
        }
    }
    val copy: @Composable (Modifier) -> Unit = { modifier ->
        Column(modifier, verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(t.name, style = Wain.Font.body.copy(lineHeight = 21.sp, fontWeight = FontWeight.SemiBold))
            Text(t.blurb, style = Wain.Font.footnote.copy(fontSize = 14.sp, lineHeight = 19.sp, color = Wain.secondary))
        }
    }
    if (large) {
        Row(reads.fillMaxWidth().padding(vertical = 10.dp, horizontal = 4.dp), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            BotFace(t.id, t.avatar, 32.dp)
            Column(Modifier.weight(1f), horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(8.dp)) {
                copy(Modifier.fillMaxWidth())
                button()
            }
        }
    } else {
        Row(
            reads.fillMaxWidth().defaultMinSize(minHeight = 86.dp).padding(vertical = 10.dp, horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            BotFace(t.id, t.avatar, 46.dp)
            copy(Modifier.weight(1f))
            button()
        }
    }
}

/**
 * `create_template_bot`, and where it fails, a bot from this template with no chat that appeared
 * during the call: one a lost reply made, opened rather than made twice.
 */
private suspend fun make(store: Store, at: String, t: BotTemplate, space: String?): Bot {
    if (space != null) store.botSpacesBlocked(at)?.let { throw WainError(it) }
    // Read fresh, not from the cache: a bot missing there would read as new.
    val before = decodeList<Bot>(store.call(at, "list_bots")).map { it.id }.toSet()
    return try {
        decodeOrNull<Bot>(store.call(at, "create_template_bot", jsonOf("template" to t.id, "device" to "android", "space" to space)))
            ?: throw WainError("The bot wasn't made.")
    } catch (e: Exception) {
        decodeList<Bot>(runCatching { store.call(at, "list_bots") }.getOrNull()).firstOrNull {
            it.id !in before && it.template == t.id && store.botChat(at, it).isEmpty()
        } ?: throw e
    }
}
