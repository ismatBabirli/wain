package com.wainhq.wain

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.input.key.Key
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.performSemanticsAction
import androidx.compose.ui.test.pressKey
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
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

    @Test fun keyboardBrowsingKeepsFocusWhenTheSelectedReplyConfirms() {
        val store = ApplicationProvider.getApplicationContext<WainApplication>().store
        val key = SessionKey("pause-proof", UUID.randomUUID().toString())
        val replies = List(3) { index ->
            CloudReply(UUID.randomUUID().toString(), "Saved proof reply $index", CloudReplyPhase.Unconfirmed,
                createdAt = 1_765_000_000_000L + index * 60_000)
        }
        rule.setContent { WainTheme { CompositionLocalProvider(LocalStore provides store) { ReplyDock(key) } } }
        try {
            rule.runOnIdle {
                store.setItem(key, SessionItem(key.id, harness = "claude", status = "idle"))
                store.drafts[key] = "Unrelated composer draft"
                replies.forEach { store.recordCloudReplyFailure(key, it) }
            }
            val newer = rule.onNode(hasContentDescription("Newer saved message"))
            InstrumentationRegistry.getInstrumentation().setInTouchMode(false)
            newer.performSemanticsAction(SemanticsActions.RequestFocus) { request -> check(request()) }
            newer.assertIsFocused()
            newer.performKeyInput { pressKey(Key.Enter) }
            rule.onNode(hasText("Saved message 2 of 3")).assertExists()
            rule.onNode(hasText(replies[1].text)).assertExists()
            rule.runOnIdle { store.confirmCloudReplyFailure(key, replies[1].id) }
            rule.onNode(hasText("Saved message 2 of 2")).assertExists()
            rule.onNode(hasText(replies[2].text)).assertExists()
            newer.assertIsFocused()
            rule.runOnIdle { check(store.drafts[key] == "Unrelated composer draft") }
        } finally {
            rule.runOnIdle {
                replies.forEach { store.resolveCloudReplyFailure(key, it.id) }
                store.drafts.remove(key)
                store.setItem(key, null)
            }
        }
    }
}
