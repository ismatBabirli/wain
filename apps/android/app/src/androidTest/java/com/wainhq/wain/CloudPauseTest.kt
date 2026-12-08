package com.wainhq.wain

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import com.wainhq.wain.model.CloudMachine
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.store.CloudReply
import com.wainhq.wain.store.CloudReplyPhase
import com.wainhq.wain.ui.CloudMachineSheet
import com.wainhq.wain.ui.LocalStore
import com.wainhq.wain.ui.ReplyDock
import com.wainhq.wain.ui.WainTheme
import com.wainhq.wain.wire.SessionItem
import java.util.UUID
import org.junit.Rule
import org.junit.Test

class CloudPauseTest {
    @get:Rule val rule = createComposeRule()

    @Test fun anIdleDispatchShowsBothStopControls() {
        val store = ApplicationProvider.getApplicationContext<WainApplication>().store
        val key = SessionKey("pause-proof", UUID.randomUUID().toString())
        val machine = CloudMachine(id = key.id, phase = "awake", host = "cloud")
        val showSheet = mutableStateOf(false)
        rule.setContent {
            WainTheme {
                CompositionLocalProvider(LocalStore provides store) {
                    ReplyDock(key)
                    if (showSheet.value) CloudMachineSheet(machine.id, key) { showSheet.value = false }
                }
            }
        }
        try {
            rule.runOnIdle {
                store.setItem(key, SessionItem(key.id, harness = "opencode", status = "idle"))
                store.cloud.machines[machine.id] = machine
            }
            val stop = rule.onNode(hasContentDescription("Stop"))
            stop.assertDoesNotExist()
            rule.runOnIdle {
                val reply = CloudReply(UUID.randomUUID().toString(), "The writer is blocked", CloudReplyPhase.Dispatching)
                store.saveCloudReply(key, reply)
            }
            stop.assertIsEnabled()
            rule.runOnIdle { showSheet.value = true }
            rule.onNode(hasText("Pause after this reply")).assertIsEnabled()
            rule.onNode(hasText("Stop and pause now")).performClick()
            rule.onNode(hasText("Stop and pause now?")).assertExists()
            rule.onNode(hasText("Keep working")).assertIsEnabled()
        } finally {
            rule.runOnIdle {
                store.saveCloudReply(key, null)
                store.cloud.machines.remove(machine.id)
                store.setItem(key, null)
            }
        }
    }
}
