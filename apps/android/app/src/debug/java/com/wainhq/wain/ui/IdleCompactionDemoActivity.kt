package com.wainhq.wain.ui

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.wainhq.wain.store.CompactPhase
import com.wainhq.wain.wire.Payload

/**
 * Idle compaction's surfaces (#515) in every state, for screenshots: the settled rows,
 * the dock phase line, and the Settings switch on and off.
 * `adb shell am start -n com.plorigo.wain/com.wainhq.wain.ui.IdleCompactionDemoActivity --ez dark false`
 */
class IdleCompactionDemoActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Wain.dark = intent.getBooleanExtra("dark", Wain.dark)
        setContent {
            WainTheme {
                Box(Modifier.fillMaxSize().background(Wain.page)) {
                    Column(
                        Modifier.systemBarsPadding().verticalScroll(rememberScrollState()).padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        for (compacted in demoRows) CompactionLine(compacted)
                        for (phase in CompactPhase.entries) {
                            Row(
                                Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Orb(OrbKind.Working, size = 16.dp)
                                Text(phase.text, style = Wain.Font.footnote.copy(color = Wain.secondary))
                            }
                        }
                        DemoSwitchRow()
                    }
                }
            }
        }
    }
}

private val demoRows = listOf(
    Payload.ContextCompacted(152_000, 16_000, "before_sending"),
    Payload.ContextCompacted(152_000, 16_000, "idle"),
    Payload.ContextCompacted(null, null, "idle"),
    Payload.ContextCompacted(152_000, 16_000, null),
    Payload.ContextCompacted(
        null, null, null,
        error = "Auto-compaction failed: prompt is too long: 152000 tokens (context limit 131072)",
    ),
)

@Composable
private fun DemoSwitchRow() {
    var on by remember { mutableStateOf(true) }
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text("Automatic idle compaction", style = Wain.Font.body)
            Text(
                "Shortens long idle chats to lower the cost of your next message.",
                style = Wain.Font.footnote.copy(color = Wain.tertiary),
            )
        }
        Switch(
            on, { on = it },
            colors = SwitchDefaults.colors(
                checkedTrackColor = Wain.primary, checkedThumbColor = Wain.onPrimary,
                uncheckedTrackColor = Wain.off, uncheckedThumbColor = Wain.secondary,
                uncheckedBorderColor = Wain.off,
            ),
        )
    }
}
