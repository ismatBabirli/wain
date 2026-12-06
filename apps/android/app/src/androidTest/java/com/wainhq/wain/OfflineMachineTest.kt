package com.wainhq.wain

import android.graphics.Bitmap
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.store.NewTask
import com.wainhq.wain.ui.LocalNewTask
import com.wainhq.wain.ui.LocalStore
import com.wainhq.wain.ui.NewTaskSheet
import com.wainhq.wain.ui.Wain
import com.wainhq.wain.ui.WainTheme
import java.io.File
import org.junit.Rule
import org.junit.Test

/**
 * #340: a paired machine that's down stays in New task's machine menu, greyed with the Servers
 * list's word for it, and can't be picked. "Build box" never answers, so no server is needed;
 * with a scratch one it sits beside "Worker", which is up:
 *
 *     ./gradlew connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.class=com.wainhq.wain.OfflineMachineTest \
 *       [-P….wainUrl=ws://10.0.2.2:… -P….wainToken=…] [-P….wainSuffix=dark]
 *
 * Shots land in the app's files dir under `shots/`. The servers it adds are removed again.
 */
class OfflineMachineTest {
    @get:Rule val rule = createComposeRule()

    private val args = InstrumentationRegistry.getArguments()
    private val main = InstrumentationRegistry.getInstrumentation()

    @Test fun aDownMachineIsListedGreyed() {
        val store = ApplicationProvider.getApplicationContext<WainApplication>().store
        val worker = args.getString("wainUrl")
        val before = store.servers.map { it.id }.toSet()
        main.runOnMainSync {
            store.addServer("Build box", "ws://127.0.0.1:9", "never-used")
            worker?.let { store.addServer("Worker", it, args.getString("wainToken")!!) }
        }
        val added = store.servers.filter { it.id !in before }
        try {
            worker?.let { url -> rule.waitUntil(30_000) { store.servers.any { it.url == url && store.serverState[it.id] == ConnState.Connected } } }
            Wain.dark = args.getString("wainSuffix")?.startsWith("dark") == true
            val task = NewTask(store, main.targetContext)
            rule.setContent {
                WainTheme {
                    CompositionLocalProvider(LocalStore provides store, LocalNewTask provides task) { NewTaskSheet({}, {}, {}) {} }
                }
            }
            rule.onNode(hasText("Machine")).performClick()
            // Before the check, so a run that fails it still shows what the menu held.
            snap("machine-menu-offline")
            rule.onNode(hasText("Build box")).assertIsNotEnabled()
        } finally {
            main.runOnMainSync { added.forEach { store.removeServer(it) } }
        }
    }

    private fun snap(name: String) {
        rule.waitForIdle()
        Thread.sleep(1500)
        val shot = main.uiAutomation.takeScreenshot() ?: return
        val dir = File(main.targetContext.getExternalFilesDir(null), "shots").apply { mkdirs() }
        File(dir, "$name-${args.getString("wainSuffix") ?: "shot"}.png").outputStream().use { shot.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }
}
