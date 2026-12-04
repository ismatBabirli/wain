package com.wainhq.wain.ui

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.PhoneAndroid
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.core.content.ContextCompat
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import com.wainhq.wain.model.NotifyWords
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.store.botOf
import com.wainhq.wain.store.setChat
import com.wainhq.wain.store.setToggles
import com.wainhq.wain.store.toggles
import kotlinx.coroutines.launch
import com.wainhq.wain.push.Push
import com.wainhq.wain.voice.DictationEngine
import com.wainhq.wain.voice.Dictations
import com.wainhq.wain.voice.PhoneSpeech
import com.wainhq.wain.voice.canDictate
import com.wainhq.wain.voice.dictationEngine

/**
 * This phone's own switch, then the reader's four, one set for every device (#224), and the chats
 * a bot gave a setting of their own. The four show only with a server that decides alerts; an
 * older one keeps its own rules. Android having Wain's notifications off is said, since no switch
 * here can undo it.
 */
@Composable
fun NotificationSettings(back: () -> Unit) {
    val store = LocalStore.current
    val context = LocalContext.current
    var blocked by remember { mutableStateOf(!Push.allowedBySystem()) }
    // Back from Android's own settings is where the answer changes.
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { blocked = !Push.allowedBySystem() }
    fun androidSettings() = context.startActivity(
        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName),
    )

    SettingsPage("Notifications", back) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            if (Push.available) RowGroup { SwitchRow("Allow notifications", Push.enabled) { Push.set(it) } }
            else Text("Push isn't set up in this build of Wain.", Modifier.padding(horizontal = 4.dp), style = Wain.Font.footnote.copy(color = Wain.secondary))
            if (Push.available && Push.enabled && blocked) {
                Text(
                    buildAnnotatedString {
                        append("Android has notifications off for Wain. ")
                        withStyle(SpanStyle(textDecoration = TextDecoration.Underline)) { append("Turn them on in Settings.") }
                    },
                    Modifier.padding(horizontal = 12.dp).clickable(role = Role.Button) { androidSettings() },
                    style = Wain.Font.footnote.copy(color = Wain.secondary),
                )
            }
        }
        if (store.notify.isNotEmpty()) {
            val t = store.toggles
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                GroupLabel("Notify me about")
                RowGroup {
                    val rows = listOf(
                        Triple("Questions and approvals", "Permission requests, questions, secrets and logins a task needs from you.", t.asks) to { on: Boolean -> t.copy(asks = on) },
                        Triple("Messages to me", "A bot or session writes to you: a finished job, a result, a problem it can't fix.", t.messages) to { on: Boolean -> t.copy(messages = on) },
                        Triple("Ready to merge", "A pull request is ready to land.", t.ready) to { on: Boolean -> t.copy(ready = on) },
                        Triple("Failures", "A session crashed, lost its connection or got stuck, and no bot is handling it.", t.failures) to { on: Boolean -> t.copy(failures = on) },
                    )
                    rows.forEachIndexed { i, (row, next) ->
                        if (i > 0) HorizontalDivider(color = Wain.hairline, modifier = Modifier.padding(start = 16.dp))
                        // Not held back by Allow being off: these are every device's, and that switch is this phone's.
                        SwitchRow(row.first, row.third, detail = row.second) { store.setToggles(next(it)) }
                    }
                }
                GroupLabel("Off stops that kind's banners, sounds and pushes. Unread marks and Waiting on you stay.")
                GroupLabel("Messages between bots, tasks and routines never notify you. To change this for one chat, ask a bot.")
                GroupLabel("Changes apply to all your devices. Allow notifications is for this phone only.")
            }
            NotifyChats()
        }
        RowGroup {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 64.dp).clickable { androidSettings() }.padding(start = 16.dp, end = 16.dp, top = 10.dp, bottom = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text("More in Android settings", style = Wain.Font.body)
                    Text("Sound, vibration and the lock screen, on this phone.", style = Wain.Font.footnote.copy(color = Wain.secondary))
                }
                Icon(Icons.AutoMirrored.Outlined.OpenInNew, null, Modifier.size(18.dp), tint = Wain.secondary)
            }
        }
    }
}

/**
 * Settings' "Chats with their own setting": each chat on every server that decides alerts, its
 * setting, and Reset. Hidden while there is none.
 */
@Composable
private fun NotifyChats() {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    var resetting by remember { mutableStateOf(setOf<String>()) }
    val chats = store.live.flatMap { s -> store.notify[s.id]?.chats.orEmpty().filter { it.live() }.map { s.id to it } }
    if (chats.isEmpty()) return
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        GroupLabel("Chats with their own setting")
        RowGroup {
            chats.forEachIndexed { i, (server, s) ->
                if (i > 0) HorizontalDivider(color = Wain.hairline, modifier = Modifier.padding(start = 60.dp))
                val botId = s.chat.removePrefix("bot:").takeIf { s.chat.startsWith("bot:") }
                val bot = botId?.let { id -> store.bots[server]?.firstOrNull { it.id == id } }
                val key = SessionKey(server, s.chat)
                // A bot's task names its bot after the setting, as the board's third row does.
                val owner = if (botId == null) store.botOf(key) else null
                val name = bot?.name ?: store.items[key]?.title?.ifEmpty { "Untitled" } ?: "A chat"
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 60.dp).padding(start = 16.dp, end = 12.dp, top = 10.dp, bottom = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    if (bot != null) BotFace(bot, 32.dp)
                    else Box(Modifier.size(32.dp).clip(RoundedCornerShape(Wain.Radius.md)).background(Wain.raised), contentAlignment = Alignment.Center) {
                        Glyph24(16.dp) { strokeGlyph(BRANCH, Wain.secondary, 2f) }
                    }
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(name, style = Wain.Font.body, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                            BellGlyph(s.muted, 13.dp, Wain.tertiary)
                            Text(
                                NotifyWords.label(s) + (owner?.let { " · ${it.name}'s task" } ?: ""),
                                style = Wain.Font.footnote.copy(color = Wain.tertiary), maxLines = 1, overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                    val busy = s.chat in resetting
                    Box(
                        Modifier.height(30.dp).clip(CircleShape).background(Wain.raised)
                            .clickable(enabled = !busy, onClickLabel = "Reset $name", role = Role.Button) {
                                resetting = resetting + s.chat
                                scope.launch {
                                    runCatching { store.setChat(server, s.chat) }
                                    resetting = resetting - s.chat
                                }
                            }
                            .padding(horizontal = 12.dp),
                        contentAlignment = Alignment.Center,
                    ) { Text("Reset", style = Wain.Font.subhead.copy(color = if (busy) Wain.tertiary else Wain.text)) }
                }
            }
        }
        GroupLabel("Set by a bot when you asked. Muted still lets questions and approvals through. Reset puts a chat back on the switches above.")
    }
}

/** A Settings page under Settings: back, its title, and its groups scrolling under them. */
@Composable
private fun SettingsPage(title: String, back: () -> Unit, content: @Composable ColumnScope.() -> Unit) {
    Column(Modifier.fillMaxSize().background(Wain.page).statusBarsPadding().navigationBarsPadding()) {
        Row(Modifier.fillMaxWidth().height(56.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back", tint = Wain.text) }
            Text(title, style = Wain.Font.headline)
        }
        Column(
            Modifier.verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(28.dp),
            content = content,
        )
    }
}

@Composable
private fun RowGroup(modifier: Modifier = Modifier, content: @Composable ColumnScope.() -> Unit) {
    Column(modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.lg)).background(Wain.card), content = content)
}


@Composable
private fun SwitchRow(label: String, on: Boolean, enabled: Boolean = true, detail: String? = null, set: (Boolean) -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 52.dp).clickable(enabled = enabled) { set(!on) }
            .padding(start = 16.dp, end = 12.dp, top = if (detail == null) 0.dp else 10.dp, bottom = if (detail == null) 0.dp else 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(label, style = Wain.Font.body)
            detail?.let { Text(it, style = Wain.Font.footnote.copy(color = Wain.secondary)) }
        }
        Switch(on, set, enabled = enabled, colors = SwitchDefaults.colors(
            checkedTrackColor = Wain.primary, checkedThumbColor = Wain.onPrimary, uncheckedTrackColor = Wain.off,
            uncheckedThumbColor = Wain.secondary, uncheckedBorderColor = Wain.off))
    }
}

/**
 * What turns the phone's voice into text — Android's recognizer on the phone or a server — the
 * record tones, and the microphone's permission. Settings.swift's `DictationSettings`.
 */
@Composable
fun DictationSettings(back: () -> Unit) {
    val store = LocalStore.current
    val context = LocalContext.current
    var mic by remember { mutableStateOf(micAllowed(context)) }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) {
        mic = micAllowed(context)
        Dictations.refreshPhone()
    }
    val chosen = store.dictationEngine(Dictations.pick)
    val onDevice = remember { PhoneSpeech.onDevice(context) }
    val service = remember { PhoneSpeech.serviceName(context) }

    SettingsPage("Dictation", back) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            GroupLabel("Transcribe on")
            RowGroup {
                EngineRow(
                    "This phone",
                    when {
                        !Dictations.phoneUsable -> "No speech service on this phone"
                        onDevice -> "On device, private"
                        else -> "Through ${service ?: "the phone's speech service"}"
                    },
                    able = Dictations.phoneUsable, chosen = chosen == DictationEngine.Phone,
                    icon = { Icon(Icons.Outlined.PhoneAndroid, null, Modifier.size(20.dp), tint = Wain.secondary) },
                ) { Dictations.choose(PhoneSpeech.PICK) }
                for (s in store.servers) {
                    HorizontalDivider(color = Wain.hairline, modifier = Modifier.padding(start = 52.dp))
                    EngineRow(
                        s.name, null, able = store.canDictate(s.id), chosen = chosen == DictationEngine.Server(s.id),
                        icon = { Icon(Icons.Outlined.Dns, null, Modifier.size(20.dp), tint = Wain.secondary) },
                    ) { Dictations.choose(s.id) }
                }
            }
            when (chosen) {
                DictationEngine.Phone -> GroupLabel(
                    if (onDevice) "Your voice is turned into text on this phone and never leaves it."
                    else "Your voice is turned into text by ${service ?: "the phone's speech service"}, which may send it to its maker.",
                )
                is DictationEngine.Server -> GroupLabel("Your voice is turned into text on this server.")
                null -> {}
            }
        }
        RowGroup {
            SwitchRow("Start and stop sounds", Dictations.sounds) { Dictations.playSounds(it) }
            HorizontalDivider(color = Wain.hairline, modifier = Modifier.padding(start = 16.dp))
            Row(
                Modifier.fillMaxWidth().heightIn(min = 52.dp).clickable {
                    context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null)))
                }.padding(start = 16.dp, end = 16.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("Microphone", Modifier.weight(1f), style = Wain.Font.body)
                Text(if (mic) "Allowed" else "Not allowed", style = Wain.Font.body.copy(color = Wain.tertiary))
                Icon(Icons.AutoMirrored.Outlined.OpenInNew, null, Modifier.padding(start = 8.dp).size(16.dp), tint = Wain.tertiary)
            }
        }
    }
}

private fun micAllowed(context: Context) =
    ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

@Composable
private fun EngineRow(name: String, detail: String?, able: Boolean, chosen: Boolean, icon: @Composable () -> Unit, pick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 52.dp).clickable(enabled = able, onClick = pick)
            .padding(start = 16.dp, end = 14.dp, top = if (detail == null) 0.dp else 8.dp, bottom = if (detail == null) 0.dp else 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Box(Modifier.alpha(if (able) 1f else 0.45f)) { icon() }
        Column(Modifier.weight(1f)) {
            Text(name, style = Wain.Font.body.copy(color = if (able) Wain.text else Wain.tertiary), maxLines = 1)
            if (detail != null) Text(detail, style = Wain.Font.footnote.copy(color = Wain.tertiary))
        }
        if (!able && detail == null) Text("Unavailable", style = Wain.Font.body.copy(color = Wain.tertiary))
        else if (chosen) Icon(Icons.Filled.Check, "Chosen", Modifier.size(20.dp), tint = Wain.text)
    }
}

/**
 * Android 13 and up ask before any alert shows. Asked once a server is up and push wants a token,
 * as iOS asks at the first connect; turned down, push stays quiet until Settings' switch asks again.
 */
@Composable
fun NotificationAsk() {
    val ask = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { Push.permissionAnswered(it) }
    LaunchedEffect(Push.wantsPermission) {
        if (Push.wantsPermission && Build.VERSION.SDK_INT >= 33) ask.launch(Manifest.permission.POST_NOTIFICATIONS)
    }
}
