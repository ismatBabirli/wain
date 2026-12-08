package com.wainhq.wain.ui

import androidx.compose.material.icons.filled.Remove
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.KeyboardArrowUp
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.outlined.Terminal
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.text.font.FontFamily
import com.wainhq.wain.store.TerminalState
import com.wainhq.wain.model.ExtraKey
import com.wainhq.wain.store.listedServers
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import com.wainhq.wain.store.Analytics
import com.wainhq.wain.store.OpenIntoBot
import com.wainhq.wain.store.allBots
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material.icons.outlined.SmartToy
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.ui.unit.DpOffset
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.selection.SelectionContainer
import com.wainhq.wain.model.Licences
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.OpenInNew
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.outlined.Cloud
import androidx.compose.material.icons.outlined.ContentCopy
import androidx.compose.material.icons.outlined.Key
import androidx.compose.material.icons.outlined.Storage
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material.icons.outlined.PrivacyTip
import androidx.compose.material.icons.outlined.Notifications
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.wainhq.wain.BuildConfig
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.net.Problem
import com.wainhq.wain.net.http
import com.wainhq.wain.net.parseConnectLine
import com.wainhq.wain.net.socketUrl
import com.wainhq.wain.store.Server
import com.wainhq.wain.store.Store
import com.wainhq.wain.wire.Welcome
import com.wainhq.wain.wire.arr
import com.wainhq.wain.wire.get
import com.wainhq.wain.wire.jsonOf
import com.wainhq.wain.wire.str
import com.wainhq.wain.wire.wireJson
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import okhttp3.Request

// Settings.swift: a card per server, then Dictation, Notifications and about. Its pages stack inside this screen.

private sealed interface Page {
    data object Root : Page
    data object Servers : Page
    data class Server(val id: String) : Page
    data object Privacy : Page
    data object Terminal : Page
    data object ExtraKeys : Page
    data object Licences : Page
    data object Secrets : Page
    data object Storage : Page
    data object Cloud : Page
    data class CloudRepos(val pick: CloudReposPick) : Page
    data class CloudSpenders(val usage: com.wainhq.wain.model.CloudBilling.Usage) : Page
    data class CloudProjectPage(val ref: CloudProjectRef) : Page
    data class CloudAddProject(val server: String, val org: CloudOrg) : Page
    data class Licence(val component: com.wainhq.wain.model.Licences.Component) : Page
}

/**
 * The one Settings screen. Opened on a server's page when a banner's Fix asks, with back going
 * to Settings itself, as on iOS; or on Cloud, as a tapped Cloud warning (#255) opens it.
 */
@Composable
fun SettingsScreen(focus: String?, back: () -> Unit, dictation: () -> Unit = {}, notifications: () -> Unit = {}, openCloud: Boolean = false, add: () -> Unit) {
    // Opened on Cloud, back leaves Settings at once: there is no Settings page under it to return to.
    val pages = remember { mutableStateListOf<Page>(if (openCloud) Page.Cloud else Page.Root).apply { if (focus != null) add(Page.Server(focus)) } }
    fun pop() = if (pages.size > 1) { pages.removeAt(pages.lastIndex); Unit } else back()
    // Counted where Cloud opens, not where its page composes, which it does again on coming back from a page over it.
    fun cloudOpened() = Analytics.feature("cloud_settings_opened", device = "android")
    LaunchedEffect(Unit) { if (openCloud) cloudOpened() }
    BackHandler(onBack = ::pop)
    LaunchedEffect(Unit) { Releases.refresh() }
    val store = LocalStore.current
    // Shown only once a server says Cloud is open to its account (#254); closed, signed out or not
    // answered yet, Settings has no Cloud at all.
    var cloud by remember { mutableStateOf(false) }
    when (val page = pages.last()) {
        Page.Root -> SettingsPage("Settings", ::pop) {
            // Again on every return to this screen, so a page closed by Cloud closing takes the row too.
            val servers = cloudServers(store)
            LaunchedEffect(servers) { cloudAnswers(store, servers).takeIf { it.isNotEmpty() }?.let { a -> cloud = a.any { it.second.available } } }
            ServerCards(5, open = { pages.add(Page.Server(it)) }, all = { pages.add(Page.Servers) }, add = add)
            RowGroup {
                if (cloud) SettingsRow("Cloud", icon = { Icon(Icons.Outlined.Cloud, null, Modifier.size(20.dp), tint = Wain.secondary) }) { cloudOpened(); pages.add(Page.Cloud) }
                SettingsRow("Dictation", icon = { Icon(Icons.Outlined.Mic, null, Modifier.size(20.dp), tint = Wain.secondary) }, onClick = dictation)
                SettingsRow("Notifications", icon = { Icon(Icons.Outlined.Notifications, null, Modifier.size(20.dp), tint = Wain.secondary) },
                    value = if (com.wainhq.wain.push.Push.enabled && com.wainhq.wain.push.Push.available) "On" else "Off", onClick = notifications)
                SettingsRow("Terminal", icon = { Icon(Icons.Outlined.Terminal, null, Modifier.size(20.dp), tint = Wain.secondary) }) { pages.add(Page.Terminal) }
                SettingsRow("Privacy", icon = { Icon(Icons.Outlined.PrivacyTip, null, Modifier.size(20.dp), tint = Wain.secondary) }) { pages.add(Page.Privacy) }
                OpenBotRow()
                SettingsRow("Storage", icon = { Icon(Icons.Outlined.Storage, null, Modifier.size(20.dp), tint = Wain.secondary) }) { pages.add(Page.Storage) }
                SettingsRow("Vault", icon = { Icon(Icons.Outlined.Key, null, Modifier.size(20.dp), tint = Wain.secondary) }) { pages.add(Page.Secrets) }
            }
            BotAutoMergeGroup()
            About { pages.add(Page.Licences) }
        }
        Page.Servers -> SettingsPage("Servers", ::pop) {
            ServerCards(null, open = { pages.add(Page.Server(it)) }, all = {}, add = add)
        }
        is Page.Server -> ServerDetail(page.id, ::pop)
        Page.Privacy -> SettingsPage("Privacy", ::pop) { Privacy() }
        Page.Terminal -> SettingsPage("Terminal", ::pop) { TerminalSettings { pages.add(Page.ExtraKeys) } }
        Page.ExtraKeys -> SettingsPage("Extra keys", ::pop) { ExtraKeysSettings() }
        Page.Secrets -> SecretsSettings(::pop)
        Page.Storage -> StorageSettings(::pop)
        Page.Cloud -> CloudSettings(::pop, repos = { pages.add(Page.CloudRepos(it)) }, spenders = { pages.add(Page.CloudSpenders(it)) }, project = { pages.add(Page.CloudProjectPage(it)) },
            addProject = { server, org -> pages.add(Page.CloudAddProject(server, org)) })
        is Page.CloudRepos -> CloudRepos(page.pick, ::pop)
        is Page.CloudSpenders -> CloudSpenders(page.usage, ::pop)
        is Page.CloudProjectPage -> CloudProjectSetup(page.ref, ::pop)
        // Added: the new project's page takes Add project's place, so back goes to Cloud.
        is Page.CloudAddProject -> AddCloudProject(page.server, page.org, ::pop) { pages[pages.lastIndex] = Page.CloudProjectPage(it) }
        Page.Licences -> SettingsPage("Open source licences", ::pop) { LicenceList { pages.add(Page.Licence(it)) } }
        is Page.Licence -> SettingsPage(page.component.name, ::pop) { LicenceText(page.component) }
    }
}

/** "Open bot at launch": one row saying Off or the bot, its menu picking either. */
@Composable
private fun OpenBotRow() {
    val store = LocalStore.current
    val bots = store.allBots
    val target = OpenIntoBot.target(bots)?.takeIf { OpenIntoBot.on }
    var open by remember { mutableStateOf(false) }
    Box {
        SettingsRow(
            "Open bot at launch", icon = { Icon(Icons.Outlined.SmartToy, null, Modifier.size(20.dp), tint = Wain.secondary) },
            value = target?.second?.name ?: "Off",
        ) { open = true }
        DropdownMenu(open, { open = false }, Modifier.widthIn(min = 220.dp), offset = DpOffset(16.dp, 0.dp), containerColor = Wain.raised) {
            fun check(on: Boolean): (@Composable () -> Unit)? = if (on) ({ Icon(Icons.Filled.Check, "Chosen", Modifier.size(20.dp), tint = Wain.text) }) else null
            DropdownMenuItem(
                text = { Text("Off", style = Wain.Font.body) },
                trailingIcon = check(target == null),
                onClick = { OpenIntoBot.turn(false); open = false },
            )
            bots.forEach { (server, bot) ->
                DropdownMenuItem(
                    text = {
                        Column {
                            Text(bot.name, style = Wain.Font.body, maxLines = 1)
                            // Two servers can each hold a bot of one name.
                            if (store.live.size > 1) Text(store.name(server), style = Wain.Font.footnote.copy(color = Wain.tertiary), maxLines = 1)
                        }
                    },
                    leadingIcon = { BotFace(bot, 22.dp) },
                    trailingIcon = check(target?.first == server && target.second.id == bot.id),
                    onClick = { OpenIntoBot.pick(server, bot.id); OpenIntoBot.turn(true); open = false },
                )
            }
        }
    }
}

/** A page: its bar, then its groups on the card fill, 28dp apart. */
@Composable
internal fun SettingsPage(title: String, back: () -> Unit, fill: Color = Wain.card, content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxSize().background(fill).statusBarsPadding().navigationBarsPadding()) {
        Row(Modifier.fillMaxWidth().height(56.dp).padding(end = 16.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back", tint = Wain.text) }
            Text(title, style = Wain.Font.headline, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 16.dp).padding(top = 12.dp, bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(28.dp),
            content = content,
        )
    }
}

/** Version, then the site's pages, each opening in the browser, then the licences page. */
@Composable
private fun About(licences: () -> Unit) {
    val context = LocalContext.current
    RowGroup {
        SettingsRow("Version", value = "${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})", trailing = false)
        for ((label, url) in listOf(
            "Website" to "https://wainhq.com",
            "Docs" to "https://wainhq.com/docs",
            "Privacy Policy" to "https://wainhq.com/docs/reference/privacy",
            "Terms of Service" to "https://wainhq.com/terms",
        )) {
            RowDivider()
            SettingsRow(label, external = true) { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) }
        }
        RowDivider()
        SettingsRow("Open source licences", onClick = licences)
    }
}

/** Usage counts and crash reports, a switch each, both on by default; [Analytics] reads them per event. */
@Composable
private fun Privacy() {
    val context = LocalContext.current
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        RowGroup {
            SwitchRow("", Analytics.usage, content = { SwitchLabel("Share usage data", "Which version you run and the days you open it, under a random id.") }) { Analytics.turnUsage(it) }
            RowDivider()
            SwitchRow("", Analytics.crashes, content = { SwitchLabel("Send crash reports", "Where Wain broke in its own code. Never the error's text.") }) { Analytics.turnCrashes(it) }
        }
        Text(
            buildAnnotatedString {
                append("The ")
                withStyle(SpanStyle(color = Wain.text, textDecoration = TextDecoration.Underline)) { append("privacy policy") }
                append(" lists every field Wain sends, and what it never sends.")
            },
            Modifier.padding(horizontal = 4.dp).clickable {
                context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse("https://wainhq.com/docs/reference/privacy")))
            },
            style = Wain.Font.footnote.copy(color = Wain.tertiary),
        )
    }
}

/** The built-in terminal on this phone (#271): text size, cursor, blink, and which extra keys the row holds. */
@Composable
private fun TerminalSettings(keys: () -> Unit) {
    val t = LocalStore.current.terminals
    val size = if (t.fontSize == 0f) TerminalState.BASE_SIZE else t.fontSize
    fun set(v: Float) = t.saveFont(v.coerceIn(TerminalState.RANGE))
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        RowGroup {
            Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(start = 16.dp, end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f).padding(vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text("Text size", style = Wain.Font.body)
                    Text("${size.toInt()} sp. ${if (t.fontSize == 0f) "Starts at your phone's text size. " else ""}Pinch the terminal to change it.",
                        style = Wain.Font.footnote.copy(color = Wain.tertiary))
                }
                IconButton({ set(size - 1) }, enabled = size > TerminalState.RANGE.start) { Icon(Icons.Filled.Remove, "Smaller", tint = Wain.text) }
                IconButton({ set(size + 1) }, enabled = size < TerminalState.RANGE.endInclusive) { Icon(Icons.Filled.Add, "Larger", tint = Wain.text) }
            }
            if (t.fontSize != 0f) {
                RowDivider()
                SettingsRow("Follow my phone's text size", trailing = false) { t.saveFont(0f) }
            }
        }
        GroupLabel("Cursor and keys")
        RowGroup {
            Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Text("Cursor", Modifier.weight(1f), style = Wain.Font.body)
                Row(Modifier.clip(RoundedCornerShape(Wain.Radius.sm)).background(Wain.tile).padding(2.dp)) {
                    for ((id, label) in listOf("block" to "Block", "bar" to "Bar", "underline" to "Underline")) {
                        val on = t.cursor == id
                        Text(label, Modifier.clip(RoundedCornerShape(Wain.Radius.sm - 2.dp)).background(if (on) Wain.raised else Color.Transparent)
                            .clickable { t.saveCursor(id) }.semantics { selected = on }.padding(horizontal = 10.dp, vertical = 6.dp),
                            style = Wain.Font.footnoteStrong.copy(color = if (on) Wain.text else Wain.secondary))
                    }
                }
            }
            RowDivider()
            SwitchRow("", t.blink, content = { SwitchLabel("Blink", if (t.blink) "On. Removed animations keep it still." else "Off. A still cursor is easier to find.") }) { t.saveBlink(it) }
            RowDivider()
            Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).clickable(onClick = keys).padding(start = 16.dp, end = 14.dp, top = 8.dp, bottom = 8.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text("Extra keys", style = Wain.Font.body)
                    Text(ExtraKey.parse(t.keys).joinToString(" ") { it.label }, style = Wain.Font.footnote.copy(color = Wain.tertiary, fontFamily = FontFamily.Monospace),
                        maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                Chevron(false)
            }
        }
        GroupLabel("Extra keys picks the keys above the keyboard and their order. These apply to this phone only.")
    }
}

/** The key row's keys in order: move one up or down, hide it, or bring a hidden one back. */
@Composable
private fun ExtraKeysSettings() {
    val t = LocalStore.current.terminals
    val shown = ExtraKey.parse(t.keys)
    val hidden = ExtraKey.entries.filter { it !in shown }
    fun save(list: List<ExtraKey>) = t.saveKeys(if (list == ExtraKey.defaults) "" else ExtraKey.save(list))
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        GroupLabel("In the row")
        RowGroup {
            shown.forEachIndexed { i, k ->
                if (i > 0) RowDivider()
                Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text(k.label, Modifier.padding(end = 8.dp).widthIn(min = 48.dp), style = Wain.Font.body.copy(fontFamily = FontFamily.Monospace), softWrap = false)
                    Text(k.spoken, Modifier.weight(1f), style = Wain.Font.body.copy(color = Wain.secondary))
                    IconButton({ save(shown.toMutableList().apply { add(i - 1, removeAt(i)) }) }, enabled = i > 0) {
                        Icon(Icons.Filled.KeyboardArrowUp, "Move ${k.spoken} up", tint = if (i > 0) Wain.text else Wain.tertiary)
                    }
                    IconButton({ save(shown.toMutableList().apply { add(i + 1, removeAt(i)) }) }, enabled = i < shown.lastIndex) {
                        Icon(Icons.Filled.KeyboardArrowDown, "Move ${k.spoken} down", tint = if (i < shown.lastIndex) Wain.text else Wain.tertiary)
                    }
                    IconButton({ save(shown - k) }, enabled = shown.size > 1) { Icon(Icons.Filled.Close, "Hide ${k.spoken}", tint = Wain.secondary) }
                }
            }
        }
        if (hidden.isNotEmpty()) {
            GroupLabel("Hidden")
            RowGroup {
                hidden.forEachIndexed { i, k ->
                    if (i > 0) RowDivider()
                    Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).clickable { save(shown + k) }.padding(start = 16.dp, end = 14.dp),
                        verticalAlignment = Alignment.CenterVertically) {
                        Text(k.label, Modifier.padding(end = 8.dp).widthIn(min = 48.dp), style = Wain.Font.body.copy(fontFamily = FontFamily.Monospace), softWrap = false)
                        Text(k.spoken, Modifier.weight(1f), style = Wain.Font.body.copy(color = Wain.secondary))
                        Icon(Icons.Filled.Add, "Show ${k.spoken}", Modifier.size(20.dp), tint = Wain.text)
                    }
                }
            }
        }
        if (t.keys.isNotEmpty()) RowGroup { SettingsRow("Reset to the default keys", trailing = false) { t.saveKeys("") } }
    }
}

@Composable
private fun SwitchLabel(label: String, detail: String) = Column(Modifier.padding(vertical = 12.dp).padding(end = 12.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
    Text(label, style = Wain.Font.body)
    Text(detail, style = Wain.Font.footnote.copy(color = Wain.tertiary))
}

/** A row per component the app ships, its licence beside it. */
@Composable
private fun LicenceList(open: (Licences.Component) -> Unit) {
    val licences = Licences.load(LocalContext.current)
    Text(
        "Wain is open source under the Apache License 2.0, and it ships these libraries under their own licences. Tap one to read it.",
        Modifier.padding(horizontal = 4.dp), style = Wain.Font.footnote.copy(color = Wain.secondary),
    )
    RowGroup {
        licences.components.forEachIndexed { i, c ->
            if (i > 0) RowDivider()
            SettingsRow(c.name, value = c.licence) { open(c) }
        }
    }
}

/** One component's licence in full: which licence, whose copyright, then its text. */
@Composable
private fun LicenceText(c: Licences.Component) {
    val text = Licences.load(LocalContext.current).licences[c.licence].orEmpty()
    SelectionContainer {
        Column(Modifier.padding(horizontal = 4.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(c.licence, style = Wain.Font.footnoteStrong.copy(color = Wain.secondary))
            Text(c.copyright, style = Wain.Font.subhead)
            Text(text, style = Wain.Font.subhead.copy(color = Wain.secondary))
        }
    }
}

/** A card per server and Add server. Past `limit`, the rest sit behind an All servers row; the full page leads with Add server. */
@Composable
private fun ServerCards(limit: Int?, open: (String) -> Unit, all: () -> Unit, add: () -> Unit) {
    val store = LocalStore.current
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        val servers = store.listedServers
        if (limit == null) AddServerCard(servers.isEmpty(), add)
        for (s in servers.take(limit ?: Int.MAX_VALUE)) ServerCard(s) { open(s.id) }
        if (limit != null && servers.size > limit) RowGroup { SettingsRow("All servers", value = "${servers.size}", onClick = all) }
        if (limit != null) AddServerCard(servers.isEmpty(), add)
    }
}

@Composable
private fun ServerCard(server: Server, onClick: () -> Unit) {
    val store = LocalStore.current
    val connected = store.serverState[server.id] == ConnState.Connected
    val update = connected && Releases.newer(store.connection(server.id)?.welcome) != null
    // Its host, or the paired server a relayed one is reached through.
    val place = server.via?.let { "via ${store.name(it.parent)}" } ?: socketUrl(server.url)?.let { Uri.parse(it).host } ?: server.url
    CardRow(onClick) {
        Tile { ServerGlyph(if (connected) Wain.text else Wain.secondary, 20.dp) }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(server.name, style = Wain.Font.body, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                StatusDot(server.id, 7.dp)
                Text(
                    buildAnnotatedString {
                        withStyle(SpanStyle(color = Wain.secondary)) { append("${store.stateLabel(server.id)} · ") }
                        withStyle(SpanStyle(color = if (update) Wain.mark else Wain.tertiary)) { append(if (update) "Update available" else place) }
                    },
                    style = Wain.Font.footnote, maxLines = 1, overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Chevron(false)
    }
}

@Composable
private fun AddServerCard(first: Boolean, onClick: () -> Unit) {
    CardRow(onClick) {
        Tile { Icon(Icons.Filled.Add, null, Modifier.size(22.dp), tint = Wain.text) }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text("Add server", style = Wain.Font.body)
            // No server yet: the card says what a server is.
            if (first) Text("Pair with a machine running Wain.", style = Wain.Font.footnote.copy(color = Wain.secondary))
        }
        Chevron(false)
    }
}

@Composable
private fun CardRow(onClick: () -> Unit, content: @Composable androidx.compose.foundation.layout.RowScope.() -> Unit) {
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.group)).background(Wain.raised).clickable(onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        content = content,
    )
}

/** A 40dp icon tile on a raised card. */
@Composable
private fun Tile(size: Dp = 40.dp, content: @Composable () -> Unit) {
    Box(Modifier.size(size).clip(RoundedCornerShape(Wain.Radius.tile)).background(Wain.tile), contentAlignment = Alignment.Center) { content() }
}

/** A server: two stacked units, each with its light. The holes are cut, so whatever the glyph sits on shows through. */
@Composable
fun ServerGlyph(color: Color, size: Dp) {
    Canvas(Modifier.size(size)) {
        val s = this.size.width / 24f
        val p = Path().apply { fillType = PathFillType.EvenOdd }
        for (top in listOf(2f, 12.5f)) {
            p.addRoundRect(RoundRect(Rect(Offset(s, top * s), androidx.compose.ui.geometry.Size(22 * s, 8.5f * s)), CornerRadius(2.5f * s)))
            p.addOval(Rect(Offset(4.5f * s, (top + 2.75f) * s), androidx.compose.ui.geometry.Size(3 * s, 3 * s)))
        }
        drawPath(p, color)
    }
}

/** A server's dot: green working, yellow needs the reader, dim on its way, grey when switched off. */
@Composable
fun StatusDot(server: String, size: Dp = 8.dp) {
    val store = LocalStore.current
    val state = store.serverState[server]
    val tone = when {
        store.servers.firstOrNull { it.id == server }?.on == false -> Wain.tertiary
        state == ConnState.Connected -> if (store.loadErrors[server] == null) Wain.add else Wain.mark
        state is ConnState.Failed && !state.problem.retries -> Wain.mark
        else -> Wain.dim
    }
    Box(Modifier.size(size).clip(CircleShape).background(tone))
}

/** Rows sharing one raised card, as a grouped list draws them. */
@Composable
fun RowGroup(fill: Color = Wain.raised, radius: Dp = Wain.Radius.lg, content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(radius)).background(fill), content = content)
}

@Composable
fun RowDivider(inset: Dp = 16.dp) = HorizontalDivider(Modifier.padding(start = inset), color = Wain.hairline)

@Composable
fun GroupLabel(text: String) = Text(text, Modifier.padding(horizontal = 12.dp), style = Wain.Font.footnote.copy(color = Wain.tertiary))

/** One 52dp row: an icon, a label, its value on the same line, and where it goes. */
@Composable
internal fun SettingsRow(
    label: String, icon: (@Composable () -> Unit)? = null, value: String? = null, trailing: Boolean = true,
    external: Boolean = false, onClick: (() -> Unit)? = null,
) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 52.dp).then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
            .padding(start = 16.dp, end = 14.dp, top = 8.dp, bottom = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        icon?.let { Box(Modifier.width(20.dp), contentAlignment = Alignment.Center) { it() } }
        Text(label, Modifier.weight(1f), style = Wain.Font.body)
        value?.let { Text(it, style = Wain.Font.body.copy(color = Wain.secondary), maxLines = 1) }
        when {
            external -> Icon(Icons.AutoMirrored.Filled.OpenInNew, null, Modifier.size(16.dp), tint = Wain.tertiary)
            trailing && onClick != null -> Chevron(false)
        }
    }
}

@Composable
private fun SwitchRow(label: String, on: Boolean, content: (@Composable () -> Unit)? = null, set: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(start = 16.dp, end = 14.dp), verticalAlignment = Alignment.CenterVertically) {
        Box(Modifier.weight(1f)) { content?.invoke() ?: Text(label, style = Wain.Font.body) }
        Switch(on, set, colors = SwitchDefaults.colors(
            checkedTrackColor = Wain.primary, checkedThumbColor = Wain.onPrimary, uncheckedTrackColor = Wain.off,
            uncheckedThumbColor = Wain.secondary, uncheckedBorderColor = Wain.off))
    }
}

/** A labelled field, 52dp: the label in a 72dp lane, the value beside it at the same size. */
@Composable
private fun FieldRow(label: String, value: String, prompt: String, done: () -> Unit = {}, onChange: (String) -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        Text(label, Modifier.width(72.dp), style = Wain.Font.body.copy(color = Wain.secondary))
        Box(Modifier.weight(1f)) {
            if (value.isEmpty()) Text(prompt, style = Wain.Font.body.copy(color = Wain.tertiary), maxLines = 1, overflow = TextOverflow.Ellipsis)
            BasicTextField(
                value, onChange, Modifier.fillMaxWidth(),
                textStyle = Wain.Font.body,
                singleLine = true,
                cursorBrush = SolidColor(Wain.text),
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { done() }),
            )
        }
    }
}

/** A small filled capsule: a card's one action. */
@Composable
private fun Pill(label: String, enabled: Boolean = true, onClick: () -> Unit) {
    Text(
        label,
        Modifier.alpha(if (enabled) 1f else 0.45f).height(36.dp).clip(CircleShape).background(Wain.primary)
            .clickable(enabled = enabled, onClick = onClick).padding(horizontal = 16.dp, vertical = 8.dp),
        style = Wain.Font.pill.copy(color = Wain.onPrimary),
    )
}

/** One server: its state and the cure, its name, address and token, and removing it. */
@Composable
private fun ServerDetail(id: String, back: () -> Unit) {
    val store = LocalStore.current
    val server = store.servers.firstOrNull { it.id == id }
    var name by remember(id) { mutableStateOf(server?.name ?: "") }
    var token by remember(id) { mutableStateOf("") }
    var tokenSaved by remember(id) { mutableStateOf(false) }
    var removing by remember { mutableStateOf(false) }
    var scanning by remember { mutableStateOf(false) }
    var copied by remember { mutableStateOf(false) }
    val context = LocalContext.current

    fun rename() {
        val trimmed = name.trim()
        val now = store.servers.firstOrNull { it.id == id } ?: return
        if (trimmed.isNotEmpty() && trimmed != now.name) store.renameServer(id, trimmed)
    }
    val renameNow by rememberUpdatedState(::rename)
    DisposableEffect(id) { onDispose { renameNow() } }

    if (scanning) {
        ScanScreen({ link -> store.updateToken(id, link.token); scanning = false; tokenSaved = true }) { scanning = false }
        return
    }
    // Removed from under the page: there is nothing left to show.
    if (server == null) {
        LaunchedEffect(Unit) { back() }
        return
    }
    SettingsPage(server.name, back, fill = Wain.page) {
        if (server.via != null) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                RowGroup(Wain.card, Wain.Radius.group) { Box(Modifier.heightIn(min = 52.dp).padding(horizontal = 16.dp), Alignment.CenterStart) { StateLine(server) } }
                GroupLabel("Reached through ${store.name(server.via.parent)}, which shares it. It goes when ${store.name(server.via.parent)} stops sharing.")
            }
            StatusCard(id) { scanning = true }
            return@SettingsPage
        }
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            RowGroup(Wain.card, Wain.Radius.group) {
                SwitchRow("", server.on, content = { StateLine(server) }) { store.setServerOn(id, it) }
            }
            GroupLabel(if (server.on) "Off stops this phone connecting and hides its tasks. Nothing stops on the server."
                       else "Its tasks are hidden until you turn it back on. They keep running on ${server.name}.")
        }
        StatusCard(id) { scanning = true }
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            RowGroup(Wain.card, Wain.Radius.group) {
                FieldRow("Name", name, server.name, done = ::rename) { name = it }
                RowDivider()
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 52.dp).clickable {
                        (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText("Address", server.url))
                        copied = true
                    }.padding(horizontal = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text("Address", Modifier.width(72.dp), style = Wain.Font.body.copy(color = Wain.secondary))
                    Text(server.url, Modifier.weight(1f), style = Wain.Font.body, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Icon(if (copied) Icons.Filled.Check else Icons.Outlined.ContentCopy, "Copy address", Modifier.size(18.dp), tint = Wain.tertiary)
                }
                RowDivider()
                FieldRow("Token", token, "Paste a new token") { text ->
                    token = text
                    newToken(text)?.let {
                        store.updateToken(id, it)
                        token = ""
                        tokenSaved = true
                    }
                }
            }
            GroupLabel(if (tokenSaved) "New token saved." else "A whole connect line works too.")
        }
        Text(
            "Remove server",
            Modifier.fillMaxWidth().heightIn(min = 52.dp).clip(RoundedCornerShape(Wain.Radius.group)).background(Wain.card)
                .clickable { removing = true }.padding(horizontal = 16.dp, vertical = 15.dp),
            style = Wain.Font.body.copy(color = Wain.destructive),
        )
    }
    if (removing) AlertDialog(
        onDismissRequest = { removing = false },
        title = { Text("Remove ${server.name}?") },
        text = { Text("Its sessions keep running there. This phone stops showing them.") },
        confirmButton = { TextButton({ removing = false; store.removeServer(server); back() }) { Text("Remove", color = Wain.destructive) } },
        dismissButton = { TextButton({ removing = false }) { Text("Cancel", color = Wain.text) } },
        containerColor = Wain.card,
    )
}

/** A bare token, or the token out of a pasted connect line. */
private fun newToken(text: String): String? {
    val t = text.trim()
    if (t.length == 64 && t.all { it.isDigit() || it.lowercaseChar() in 'a'..'f' }) return t
    return parseConnectLine(t)?.second
}

/** The dot, the state in a word or two, and what the server runs once it answers. */
@Composable
private fun StateLine(server: Server) {
    val store = LocalStore.current
    val w = store.connection(server.id)?.welcome
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        StatusDot(server.id)
        Text(store.stateLabel(server.id), style = Wain.Font.body)
        if (server.on && store.serverState[server.id] == ConnState.Connected && w != null) {
            Text(if (w.macApp) "Wain ${w.version.orEmpty()}" else "wain ${w.release ?: w.version.orEmpty()}",
                style = Wain.Font.body.copy(color = Wain.tertiary), maxLines = 1)
        }
    }
}

/** What is wrong and its cure, else an update and its button; nothing when neither. */
@Composable
private fun StatusCard(id: String, scan: () -> Unit) {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    var updating by remember(id) { mutableStateOf(false) }
    // Said in the card: the app's toast would be the only other place.
    var updateError by remember(id) { mutableStateOf<String?>(null) }
    val health = store.health(id)
    val w = store.connection(id)?.welcome
    val newer = Releases.newer(w)
    when {
        health != null -> StatusBox(health.title, health.needsYou, {
            health.detail?.let { Text(it) }
            health.until?.let { Text(countdown(it)) }
        }) {
            when {
                health.action == Health.Action.Fix && store.serverState[id] == ConnState.Failed(Problem.Auth) -> Pill("Scan QR code", onClick = scan)
                health.action == Health.Action.Retry -> Pill("Retry") { store.retry(id) }
            }
        }
        store.serverState[id] == ConnState.Connected && w != null && newer != null -> StatusBox("Update available", true, {
            if (w.macApp) Text("$newer is out. Update Wain on that Mac.")
            else {
                Text(if (updating) "Updating. It restarts once no turn is running." else "$newer is out. It restarts once no turn is running.")
                updateError?.let { Text(sentence(it), color = Wain.destructive) }
            }
        }) {
            if (!w.macApp) Pill("Update", enabled = !updating) {
                updating = true
                updateError = null
                // `update_server` on the server's own channel; it answers once the new binary is in, and restarts onto it when idle.
                val beta = w.release?.contains("-") == true
                scope.launch {
                    try {
                        val said = store.call(id, "update_server", jsonOf("channel" to if (beta) "beta" else "stable"), timeoutMs = 320_000)
                        if (said.str == "current") updating = false
                    } catch (e: Exception) {
                        updating = false
                        updateError = e.message ?: "Update failed"
                    }
                }
            }
        }
    }
}

@Composable
private fun StatusBox(title: String, needsYou: Boolean, detail: @Composable () -> Unit, button: @Composable () -> Unit) {
    Column(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.group)).background(Wain.card).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(title, style = Wain.Font.subhead.copy(color = if (needsYou) Wain.mark else Wain.text))
            androidx.compose.material3.ProvideTextStyle(Wain.Font.footnote.copy(color = Wain.secondary)) { detail() }
        }
        button()
    }
}

/**
 * The newest stable releases, read as the desktop's `servers.rs` reads them: the CLI's for a
 * `wain-serve`, the app's for Wain on a Mac.
 */
object Releases {
    var cli by mutableStateOf<String?>(null)
        private set
    var app by mutableStateOf<String?>(null)
        private set
    private var readAt = 0L

    /** R2's channel file and update feed, which release-cli.yml and release.yml write. */
    const val CLI_FILE = "https://downloads.wainhq.com/cli/stable.json"
    const val APP_FILE = "https://downloads.wainhq.com/updates/stable.json"
    /** The fallback until the repo goes private (#268): every release tag. */
    const val GITHUB = "https://api.github.com/repos/ismatbabirli/wain/releases?per_page=100"

    /** At most hourly: GitHub, the fallback, allows 60 unauthenticated reads an hour per address. */
    suspend fun refresh() {
        if (System.currentTimeMillis() - readAt < 3_600_000) return
        val found = withContext(Dispatchers.IO) {
            read { url ->
                runCatching {
                    http.newCall(Request.Builder().url(url).build()).execute().use { r -> if (r.isSuccessful) r.body?.string() else null }
                }.getOrNull()
            }
        } ?: return
        readAt = System.currentTimeMillis()
        cli = found.first
        app = found.second
    }

    /**
     * The newest stable CLI and app versions: R2's two files, or GitHub's tags where either cannot
     * be read. `get` fetches a URL's body, null on any failure.
     */
    fun read(get: (String) -> String?): Pair<String?, String?>? {
        fun json(url: String) = get(url)?.let { runCatching { wireJson.parseToJsonElement(it) }.getOrNull() }
        val cli = json(CLI_FILE)["version"].str
        val app = json(APP_FILE)["version"].str
        if (cli != null && app != null) return cli to app
        val tags = (json(GITHUB) ?: return null).arr.mapNotNull { it["tag_name"].str }
        return newest(tags, "cli-v") to newest(tags, "v")
    }

    /** The newest stable tag under `prefix`: a prerelease's `-` past the prefix rules it out, not `cli-v`'s. */
    fun newest(tags: List<String>, prefix: String): String? =
        tags.filter { it.startsWith(prefix) && '-' !in it.removePrefix(prefix) }.map { it.removePrefix(prefix) }
            .maxWithOrNull(::compareVersions)

    /** The release a server is behind, or null: a local or dev build is never offered one. */
    fun newer(w: Welcome?): String? {
        w ?: return null
        val (running, newest) = if (w.macApp) w.version to app else w.release to cli
        if (running == null || newest == null || !behind(running, newest)) return null
        return newest
    }

    /** Whether `running` is older than the stable `newest`. A beta sorts below its own release. */
    fun behind(running: String, newest: String): Boolean {
        val base = running.substringBefore('-')
        val c = compareVersions(newest, base)
        return c > 0 || (c == 0 && base != running)
    }

    /** Numeric, part by part: 0.10.0 is past 0.9.3. */
    fun compareVersions(a: String, b: String): Int {
        val x = a.split('.').map { it.toIntOrNull() ?: 0 }
        val y = b.split('.').map { it.toIntOrNull() ?: 0 }
        for (i in 0 until maxOf(x.size, y.size)) {
            val c = (x.getOrElse(i) { 0 }).compareTo(y.getOrElse(i) { 0 })
            if (c != 0) return c
        }
        return 0
    }
}
