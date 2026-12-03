package com.wainhq.wain.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Login
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.store.Analytics
import com.wainhq.wain.wire.LoginAnswer
import com.wainhq.wain.wire.LoginRequest
import kotlinx.coroutines.launch

// LoginRequest.tsx and its lines in EventRow.tsx, restated for the phone (#168).

/**
 * Opens a server session's browser for a login card: the tab already on `site`, else `url` in a new
 * one, taken for this phone, then shown. Provided by `App`, which presents the live page; null
 * elsewhere, and the card says so.
 */
val LocalOpenServerBrowser = staticCompositionLocalOf<(suspend (key: SessionKey, site: String, url: String) -> Unit)?> { null }

/**
 * An agent asking the reader to log in to a site with `wain browser ask`. Log in hands them the
 * session's own browser on its server; what they type goes to the page there, never through the
 * chat. Done on that page answers the card, so Decline is its only answer here.
 */
@Composable
fun LoginCard(key: SessionKey, request: LoginRequest, asker: SecretParty?, modifier: Modifier = Modifier) {
    val store = LocalStore.current
    val haptics = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val openBrowser = LocalOpenServerBrowser.current
    var declining by remember { mutableStateOf(false) }
    var opening by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    // A relayed card drives its task's browser, where the phone can reach that task.
    val target = if (request.task == null) key else asker?.key
    val machine = request.task?.machine?.ifEmpty { null } ?: store.name(key.server)
    // The Wain app's own browser on the asker's machine (#210), which no phone shows: the card says where.
    val inApp = request.app || (target != null && store.browserState.appHosted[target.server] == true)
    val canLogIn = openBrowser != null && target != null && !inApp

    fun decline() {
        if (declining) return
        declining = true
        error = null
        scope.launch {
            try {
                store.declineLogin(key, request.requestId)
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
            } catch (e: Exception) {
                error = e.message ?: "Couldn't decline"
                declining = false
            }
        }
    }

    val declineButton = @Composable {
        Box(
            Modifier
                .rideLine(20.dp)
                .size(36.dp)
                .offset(x = 8.dp)
                .clip(CircleShape)
                .clickable(enabled = !declining) { decline() }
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
                asker?.takeIf { !inApp }?.let { party ->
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
                        declineButton()
                    }
                }
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(verticalAlignment = Alignment.Top) {
                        Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            Icon(Icons.Filled.Lock, null, Modifier.size(15.dp), tint = Wain.text)
                            Text(request.what, style = Wain.Font.subhead.copy(fontWeight = FontWeight.SemiBold))
                        }
                        if (asker == null || inApp) declineButton()
                    }
                    if (inApp) {
                        asker?.let { Text("Requested by ${it.title}", style = Wain.Font.subhead.copy(color = Wain.secondary), maxLines = 1, overflow = TextOverflow.Ellipsis) }
                    } else {
                        request.reason?.takeIf { it.isNotBlank() }?.let { Text(it, style = Wain.Font.subhead.copy(color = Wain.secondary)) }
                    }
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Icon(Icons.Outlined.Dns, null, Modifier.size(15.dp), tint = Wain.secondary)
                        Text("in $machine's browser", style = Wain.Font.subhead.copy(color = Wain.secondary), maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    if (inApp) Text("Open this request in Wain on $machine. Sign in, then click Done.", style = Wain.Font.subhead.copy(color = Wain.text))
                }
            }
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                FilledButton(
                    "Log in",
                    enabled = canLogIn && !declining && !opening,
                    modifier = Modifier.alpha(if (canLogIn) 1f else 0.5f),
                    icon = { Icon(Icons.AutoMirrored.Filled.Login, null, Modifier.size(18.dp), tint = Wain.onPrimary) },
                ) {
                    val open = openBrowser ?: return@FilledButton
                    val on = target ?: return@FilledButton
                    opening = true
                    error = null
                    scope.launch {
                        try {
                            open(on, request.site, request.url)
                            Analytics.feature("browser_takeover", via = "ask")
                        } catch (e: Exception) {
                            error = sentence(e.message ?: "Couldn't open the browser")
                        } finally {
                            opening = false
                        }
                    }
                }
                error?.let { Text(it, style = Wain.Font.footnote.copy(color = Wain.destructive)) }
            }
        }
        Text(
            if (openBrowser == null && !inApp) "Log in from Wain on your computer: this build can't drive $machine's browser yet."
            else "You type into $machine's browser. Your password stays out of chat. Every session on $machine can use the login once you're done.",
            Modifier.padding(horizontal = 16.dp),
            style = Wain.Font.footnote.copy(color = Wain.tertiary),
        )
    }
}

/** "Logged in to linear.app · kept on worker-ai", or "Declined the login", for the task where a bot's chat relayed it. */
@Composable
fun LoginAnswerLine(answer: LoginAnswer, server: String?) {
    val store = LocalStore.current
    val party = answer.task?.let { t -> server?.let { store.secretTaskParty(it, t) } }
    val machine = answer.task?.machine?.ifEmpty { null } ?: server?.let { store.name(it) } ?: "the server"
    LoginLine {
        if (answer.outcome == "declined") {
            Text(if (party != null) "Declined the login for" else "Declined the login", style = lineStyle)
            party?.let { PartyChip(it) }
        } else {
            Text("Logged in to ${answer.site}" + if (party != null) " for" else " · kept on $machine", style = lineStyle, maxLines = 1, overflow = TextOverflow.Ellipsis)
            party?.let {
                PartyChip(it)
                Text("· kept on $machine", style = lineStyle, maxLines = 1)
            }
        }
    }
}

/** A task's note that it asked its bot, on another machine, for a login. */
@Composable
fun LoginAskedLine(site: String, key: SessionKey?) {
    val store = LocalStore.current
    val bot = key?.let { store.botAbove(it) }
    LoginLine {
        Text("Asked", style = lineStyle)
        if (bot != null) PartyChip(bot) else Text("its bot", style = lineStyle)
        Text("to log in to $site", style = lineStyle)
    }
}

@Composable
private fun LoginLine(content: @Composable RowScope.() -> Unit) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Icon(Icons.AutoMirrored.Filled.Login, null, Modifier.size(15.dp), tint = Wain.tertiary)
        content()
    }
}
