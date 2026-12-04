package com.wainhq.wain

import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.wainhq.wain.model.NotifyState
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.ui.LocalStore
import com.wainhq.wain.ui.NotificationSettings
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertNotEquals
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test

/**
 * Against a seeded `wain-serve` that decides alerts (apps/ios/scripts/notify_seed.py):
 *
 *     ./gradlew connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.wainToken=<token> \
 *       -Pandroid.testInstrumentationRunnerArguments.wainUrl=ws://10.0.2.2:47225
 *
 * Skipped without a token. The server it adds is removed again, whatever happens.
 */
class NotifySettingsTest {
    @get:Rule val rule = createComposeRule()

    @Test fun aSwitchMovesTheServersCopy() {
        val args = InstrumentationRegistry.getArguments()
        val token = args.getString("wainToken")
        assumeTrue("no wainToken given", token != null)
        val url = args.getString("wainUrl") ?: "ws://10.0.2.2:47225"
        val store = ApplicationProvider.getApplicationContext<WainApplication>().store
        val main = InstrumentationRegistry.getInstrumentation()
        main.runOnMainSync { store.addServer("Notify test", url, token!!) }
        val server = store.servers.first { it.url == url }.id
        try {
            rule.waitUntil(30_000) { store.serverState[server] == ConnState.Connected && store.notify[server] != null }
            rule.setContent { CompositionLocalProvider(LocalStore provides store) { NotificationSettings {} } }
            val before = read(store, server).toggles

            rule.onNode(hasText("Ready to merge")).performScrollTo().performClick()

            rule.waitUntil(15_000) { read(store, server).toggles.ready != before.ready }
            val after = read(store, server).toggles
            assertNotEquals(before.at, after.at)
            // Put back as it was, so the seeded server reads the same for the next run.
            rule.onNode(hasText("Ready to merge")).performClick()
            rule.waitUntil(15_000) { read(store, server).toggles.ready == before.ready }
        } finally {
            main.runOnMainSync { store.servers.firstOrNull { it.id == server }?.let { store.removeServer(it) } }
        }
    }

    /** The server's own copy, never the phone's. */
    private fun read(store: com.wainhq.wain.store.Store, server: String): NotifyState =
        runBlocking { NotifyState.decode(store.call(server, "notify_state"))!! }
}
