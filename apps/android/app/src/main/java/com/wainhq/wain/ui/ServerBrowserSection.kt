package com.wainhq.wain.ui

import android.net.Uri
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Login
import androidx.compose.material.icons.outlined.Language
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.store.BrowserMetrics
import com.wainhq.wain.store.Store
import com.wainhq.wain.store.browserSetup
import com.wainhq.wain.store.openInBrowser
import com.wainhq.wain.store.retryBrowserSetup
import com.wainhq.wain.store.takeBrowser
import com.wainhq.wain.wire.BrowserSetup
import com.wainhq.wain.wire.BrowserTab
import com.wainhq.wain.wire.bareUrl
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** A sheet section's small heading, with the server mark where it names the browser. */
@Composable
fun SectionLabel(text: String, glyph: Boolean = false) {
    Row(Modifier.padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        if (glyph) ServerGlyph(Wain.secondary, 14.dp)
        Text(text, style = Wain.Font.footnoteStrong.copy(color = Wain.secondary))
    }
}

/**
 * The session's own browser on its server (#168): a row per tab, each opening it live, and the
 * way to log in to a site before any agent asks. While the server still fetches its browser
 * (#169) that says so instead, and a site asked for meanwhile opens once it is ready.
 */
@Composable
fun ServerBrowserSection(key: SessionKey, modifier: Modifier = Modifier) {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    val context = LocalContext.current
    var showing by remember { mutableStateOf<Int?>(null) }
    var logging by remember { mutableStateOf(false) }
    var site by remember { mutableStateOf("") }
    var opening by remember { mutableStateOf(false) }
    // A site asked for while the browser was not there yet.
    var waiting by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var setup by remember { mutableStateOf<BrowserSetup?>(null) }
    var round by remember { mutableIntStateOf(0) }

    val name = store.name(key.server)
    val welcome = store.connection(key.server)?.welcome
    val live = welcome?.liveBrowser != null
    val connected = store.serverState[key.server] == ConnState.Connected
    val list = store.browserState.lists[key]

    // Opens the site on the server with this phone already driving, then shows it.
    fun open(url: String) {
        val c = store.connection(key.server) ?: return
        opening = true
        error = null
        waiting = url
        scope.launch {
            try {
                val tab = store.openInBrowser(c, key, url)
                waiting = null
                // Sized once the page is up; the take is what matters first.
                store.takeBrowser(c, key, tab, BrowserMetrics.screen(context.resources.displayMetrics), BROWSER_DEVICE)
                logging = false
                site = ""
                showing = tab
            } catch (e: Exception) {
                // Refused for want of a browser: the setup state says so, and the site waits for it.
                val now = runCatching { store.browserSetup(c).first }.getOrNull()
                setup = now
                if (now != null) round++ else {
                    waiting = null
                    error = sentence(e.message ?: "Couldn't open it")
                }
            } finally {
                opening = false
            }
        }
    }

    // Until the browser is ready; a server older than the command draws no setup state.
    LaunchedEffect(round, live && connected) {
        val c = store.connection(key.server)
        if (!live || !connected || c == null) {
            setup = null
            return@LaunchedEffect
        }
        while (true) {
            try {
                val (now, ready) = store.browserSetup(c)
                val was = setup
                setup = now
                if (was != null && now == null && !opening) waiting?.let(::open)
                if (ready) return@LaunchedEffect
                delay(1000)
            } catch (e: Exception) {
                setup = null
                if (e.message.orEmpty().contains("unknown command")) return@LaunchedEffect
                delay(5000)
            }
        }
    }

    Column(modifier, verticalArrangement = Arrangement.spacedBy(8.dp)) {
        SectionLabel("$name's browser", glyph = true)
        val s = setup
        when {
            // Its pages are in the Wain app on that machine (#210), alone.
            store.browserState.appHosted[key.server] == true -> Text(
                "Open Wain on $name to see this session's pages.",
                Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.lg)).background(Wain.raised).padding(14.dp),
                style = Wain.Font.subhead.copy(color = Wain.text),
            )
            !live -> Text("Update $name to watch and drive its browser here.", Modifier.padding(horizontal = 4.dp),
                style = Wain.Font.subhead.copy(color = Wain.secondary))
            s != null -> Box(Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.lg)).background(Wain.raised).padding(16.dp)) {
                BrowserSetupBlock(name, s, waiting != null) {
                    val c = store.connection(key.server) ?: return@BrowserSetupBlock
                    scope.launch {
                        store.retryBrowserSetup(c)
                        // Drawn at once: the server starts in a task of its own, so a read straight after can still say it failed.
                        setup = BrowserSetup.SettingUp(0)
                        delay(1000)
                        round++
                    }
                }
            }
            else -> Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.lg)).background(Wain.raised)) {
                list?.tabs.orEmpty().forEachIndexed { i, tab ->
                    if (i > 0) Divider()
                    TabRow(store, key, tab) { showing = tab.id }
                }
                // This Mac's sessions browse in its app while it is open.
                if (welcome?.isApp != true) {
                    if (list?.tabs.orEmpty().isNotEmpty()) Divider()
                    if (logging) Row(
                        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        val can = site.isNotBlank() && !opening && connected
                        SiteField(site, { site = it }, Modifier.weight(1f)) { if (can) open(site.trim()) }
                        Box(
                            Modifier.height(40.dp).clip(RoundedCornerShape(Wain.Radius.md)).background(Wain.primary).alpha(if (can) 1f else 0.45f)
                                .clickable(enabled = can) { open(site.trim()) }.padding(horizontal = 14.dp),
                            Alignment.Center,
                        ) { Text("Open", style = Wain.Font.pill.copy(color = Wain.onPrimary)) }
                    } else Row(
                        Modifier.fillMaxWidth().height(52.dp).clickable { logging = true }.padding(horizontal = 16.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Icon(Icons.AutoMirrored.Outlined.Login, null, Modifier.size(20.dp), tint = Wain.secondary)
                        Text("Log in to a site…", style = Wain.Font.body)
                    }
                }
            }
        }
        error?.let { Text(it, Modifier.padding(horizontal = 4.dp), style = Wain.Font.subhead.copy(color = Wain.destructive)) }
    }

    showing?.let { ServerBrowserPage(key, it) { showing = null } }
}

@Composable
private fun Divider() {
    Box(Modifier.padding(start = 48.dp).fillMaxWidth().height(1.dp).background(Wain.hairline))
}

@Composable
private fun TabRow(store: Store, key: SessionKey, tab: BrowserTab, onClick: () -> Unit) {
    val b = store.browserState
    val list = b.lists[key]
    val agent = b.doing(key, tab.id) != null && list?.driver == null
    val host = runCatching { Uri.parse(tab.url).host }.getOrNull() ?: bareUrl(tab.url)
    val who = list?.driver?.let { if (b.drivingHere(key)) "you're driving" else "driving on ${it.device}" } ?: if (agent) "agent is driving" else null
    Row(
        Modifier.fillMaxWidth().clickable(onClick = onClick).padding(horizontal = 16.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(Modifier.size(20.dp).clip(RoundedCornerShape(5.dp)).background(Wain.tile), Alignment.Center) {
            Icon(Icons.Outlined.Language, null, Modifier.size(13.dp), tint = Wain.secondary)
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(tab.title.ifEmpty { host }, style = Wain.Font.body, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(who?.let { "$host · $it" } ?: bareUrl(tab.url), style = Wain.Font.footnote.copy(color = Wain.secondary),
                maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        Box(Modifier.size(7.dp).alpha(if (agent) 1f else 0f).clip(CircleShape).background(Wain.text))
    }
}

@Composable
private fun SiteField(value: String, change: (String) -> Unit, modifier: Modifier, go: () -> Unit) {
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    BasicTextField(
        value, change,
        modifier.height(40.dp).focusRequester(focus).border(1.dp, Wain.border, RoundedCornerShape(Wain.Radius.md)),
        textStyle = Wain.Font.body,
        singleLine = true,
        cursorBrush = SolidColor(Wain.text),
        keyboardOptions = KeyboardOptions(
            capitalization = KeyboardCapitalization.None,
            autoCorrectEnabled = false,
            keyboardType = KeyboardType.Uri,
            imeAction = ImeAction.Go,
        ),
        keyboardActions = KeyboardActions(onGo = { go() }),
        decorationBox = { inner ->
            Box(Modifier.fillMaxSize().padding(horizontal = 12.dp), Alignment.CenterStart) {
                if (value.isEmpty()) Text("Site, e.g. linear.app", style = Wain.Font.body.copy(color = Wain.tertiary))
                inner()
            }
        },
    )
}

/**
 * A server's browser still being fetched, or failing to be (#169): the state in a sentence, a
 * bar while it runs and Retry where retrying can help. Drawn in the Local servers sheet, and by
 * the ask card where a site waits on it.
 */
@Composable
fun BrowserSetupBlock(name: String, setup: BrowserSetup, waiting: Boolean = false, retry: () -> Unit) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        when (setup) {
            is BrowserSetup.SettingUp -> {
                Text("$name is setting up its browser (${setup.percent}%)", style = Wain.Font.body)
                val shown by animateFloatAsState(setup.percent / 100f, label = "setup")
                Box(Modifier.fillMaxWidth().height(4.dp).clip(CircleShape).background(Wain.tile)) {
                    Box(Modifier.fillMaxWidth(shown).height(4.dp).clip(CircleShape).background(Wain.text))
                }
                Text(if (waiting) "This happens once. Your login will open when it's done." else "This happens once.",
                    style = Wain.Font.footnote.copy(color = Wain.secondary))
            }
            is BrowserSetup.Failed -> {
                Text("$name couldn't set up its browser", style = Wain.Font.body)
                setup.because?.let { Text(it, style = Wain.Font.footnote.copy(color = Wain.secondary)) }
                if (!setup.retries) Text(BrowserSetup.PLATFORMS, style = Wain.Font.footnote.copy(color = Wain.tertiary))
                else Text("Retry", Modifier.padding(top = 4.dp).clip(RoundedCornerShape(Wain.Radius.sm)).clickable(onClick = retry)
                    .padding(vertical = 4.dp), style = Wain.Font.pill.copy(color = Wain.mark))
            }
        }
    }
}
