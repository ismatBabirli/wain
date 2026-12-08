package com.wainhq.wain.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.wainhq.wain.model.ChatSetting
import com.wainhq.wain.model.NotifySet
import com.wainhq.wain.model.NotifyWords
import com.wainhq.wain.store.alertsOn
import com.wainhq.wain.store.setChat
import kotlinx.coroutines.launch

// What the phone draws of a chat's own notification setting (#224): the bell after its name,
// what a long press says about it, and the line a bot's change leaves. Notify.swift's twin.

// Lucide's bell-off, bell-ring, undo-2 and git-branch, as the boards draw them.
private const val BELL_OFF = "M10.268 21a2 2 0 0 0 3.464 0M17 17H4a1 1 0 0 1-.74-1.673C4.59 13.956 6 12.499 6 8a6 6 0 0 1 .258-1.742" +
    "M2 2l20 20M8.668 3.01A6 6 0 0 1 18 8c0 2.687.77 4.653 1.707 6.05"
private const val BELL_RING = "M10.268 21a2 2 0 0 0 3.464 0M22 8c0-2.3-.8-4.3-2-6M4 2C2.8 3.7 2 5.7 2 8" +
    "M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326"
private const val UNDO = "M9 14L4 9l5-5M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5a5.5 5.5 0 0 1-5.5 5.5H11"
internal const val BRANCH = "M6 3v12M18 9a3 3 0 1 0 0-6a3 3 0 0 0 0 6zM6 21a3 3 0 1 0 0-6a3 3 0 0 0 0 6zM18 9a9 9 0 0 1-9 9"

/** The bell itself: crossed out for Muted, with rays for Everything. */
@Composable
fun BellGlyph(muted: Boolean, size: Dp = 14.dp, tint: Color = Wain.secondary) {
    Glyph24(size) { strokeGlyph(if (muted) BELL_OFF else BELL_RING, tint, 2f) }
}

/**
 * A chat's name with its bell after it where it has a setting of its own. Read with the name,
 * "Designer, muted"; the name gives way first, so the bell is never cut.
 */
@Composable
fun BellTitle(name: String, setting: ChatSetting?, style: TextStyle, modifier: Modifier = Modifier, bell: Dp = 14.dp, maxLines: Int = 1, after: @Composable () -> Unit = {}) {
    Row(modifier, verticalAlignment = Alignment.CenterVertically) {
        Text(name, Modifier.weight(1f, fill = false), style = style, maxLines = maxLines, overflow = TextOverflow.Ellipsis)
        if (setting != null) {
            Spacer(Modifier.width(5.dp))
            Column(Modifier.semantics { contentDescription = NotifyWords.label(setting).lowercase() }) { BellGlyph(setting.muted, bell) }
        }
        after()
    }
}

/** What a long press on a row with a bell says first, over its menu: the state and since when, what it lets through, who set it. */
@Composable
fun BellExplained(setting: ChatSetting) {
    val (title, body) = NotifyWords.explained(setting)
    // Capped: a dropdown menu sizes to its widest line, and a sentence on one line would take the screen.
    Column(Modifier.widthIn(max = 300.dp).padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(title, style = TextStyle(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium, color = Wain.text))
        Text(body, style = TextStyle(fontSize = 14.sp, lineHeight = 20.sp, color = Wain.secondary))
    }
    HorizontalDivider(color = Wain.hairline, modifier = Modifier.padding(bottom = 4.dp))
}

/**
 * The line a bot's `wain notify set` leaves where the reader asked: "Notifications · Muted
 * Designer", and Undo only while the chat still holds this change.
 */
@Composable
fun NotifySetLine(server: String, set: NotifySet) {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    var busy by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    val holds = store.alertsOn(server) && store.notify[server]?.holds(set) == true
    Row(
        Modifier.fillMaxWidth().padding(start = 6.dp, top = 2.dp, bottom = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        BellGlyph(set.mode != "everything", tint = Wain.tertiary)
        Text(
            buildAnnotatedString {
                withStyle(SpanStyle(color = Wain.secondary)) { append("Notifications · ") }
                withStyle(SpanStyle(color = Wain.text, fontWeight = FontWeight.SemiBold)) { append(NotifyWords.line(set)) }
            },
            Modifier.weight(1f), style = Wain.Font.footnote,
        )
        if (holds) Row(
            Modifier.height(28.dp).clip(CircleShape).background(Wain.card).border(0.5.dp, Wain.border, CircleShape)
                .clickable(enabled = !busy, role = Role.Button) {
                    busy = true
                    scope.launch {
                        failed = runCatching { store.setChat(server, set.chat, set.previous) }.isFailure
                        busy = false
                    }
                }
                .padding(horizontal = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Glyph24(13.dp) { strokeGlyph(UNDO, Wain.text, 2f) }
            Text(if (failed) "Try again" else "Undo", style = Wain.Font.footnote)
        }
    }
}
