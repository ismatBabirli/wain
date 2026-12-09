package com.wainhq.wain

import android.graphics.Bitmap
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.assert
import androidx.compose.ui.test.hasClickAction
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.ui.BaseNoticeCard
import com.wainhq.wain.ui.LocalStore
import com.wainhq.wain.ui.SettingsScreen
import com.wainhq.wain.ui.TranscriptScreen
import com.wainhq.wain.ui.Wain
import com.wainhq.wain.ui.WainTheme
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import org.junit.Assert.assertEquals
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test

/**
 * Settings › Cloud's GitHub card and a task's lost-access line (#254), a screenshot of each state,
 * against a seeded `wain-serve` signed in to a dev site whose control port flips what the site
 * answers (`/phase/base`, `unlinked`, `suspended`, `noorg`), and whose task `wainTask` holds a
 * `cloud_github_lost` line:
 *
 *     ./gradlew connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.class=com.wainhq.wain.CloudSettingsTest \
 *       -Pandroid.testInstrumentationRunnerArguments.wainUrl=ws://10.0.2.2:… -P….wainToken=… -P….wainControl=http://10.0.2.2:… \
 *       -P….wainTask=<session id> -P….wainSuffix=dark [-P….wainCloudOnly=1]
 *
 * Shots land in the app's files dir under `shots/`. Skipped without a token; the server it adds
 * is removed again, whatever happens.
 */
class CloudSettingsTest {
    @get:Rule val rule = createComposeRule()

    private val args = InstrumentationRegistry.getArguments()
    private val main = InstrumentationRegistry.getInstrumentation()

    @Test fun baseNoticeNamesAndSetupHint() {
        var denied by mutableStateOf(false)
        rule.setContent {
            WainTheme {
                BaseNoticeCard("plorigo/wain", denied, true, { denied = true }, {}, {})
            }
        }
        rule.onNode(hasText("plorigo/wain has no base yet.")).assert(
            SemanticsMatcher.keyIsDefined(SemanticsProperties.Heading)
        )
        val build = rule.onNode(hasText("Build base") and hasClickAction())
        build.assert(SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Button))
        assertEquals("Opens Cloud project setup.", build.fetchSemanticsNode().config[SemanticsActions.OnClick].label)
        rule.onNode(hasText("Don't ask for this project") and hasClickAction()).assertExists()
        build.performClick()
        rule.onNode(hasText("Push access required")).assertExists()
        rule.onNode(hasText("Choose another project") and hasClickAction()).assertExists()
        build.assertDoesNotExist()
    }

    @Test fun cloudScreens() {
        val token = args.getString("wainToken")
        assumeTrue("no wainToken given", token != null)
        val url = args.getString("wainUrl")!!
        val control = args.getString("wainControl")!!
        phase(control, "base")
        val store = ApplicationProvider.getApplicationContext<WainApplication>().store
        main.runOnMainSync { store.addServer("Studio Mac", url, token!!) }
        val server = store.servers.first { it.url == url }.id
        try {
            rule.waitUntil(30_000) { store.serverState[server] == ConnState.Connected }
            Wain.dark = args.getString("wainSuffix") == "dark"
            var task by mutableStateOf<SessionKey?>(null)
            rule.setContent {
                WainTheme {
                    CompositionLocalProvider(LocalStore provides store) {
                        task?.let { TranscriptScreen(it, {}) {} } ?: SettingsScreen(null, {}) {}
                    }
                }
            }
            // The row shows only once the server says Cloud is open to its account.
            wait("Cloud", 30_000)
            rule.onNode(hasText("Cloud")).performClick()
            wait("Linked as ismatBabirli", 30_000)
            wait("GitHub organization · All repositories")
            snap("cloud")
            if (args.getString("wainCloudOnly") != null) return

            rule.onNode(hasContentDescription("Organization, Plorigo")).performClick()
            wait("Chatale AI")
            snap("org-picker")
            rule.onNode(hasText("Chatale AI")).performClick()
            rule.waitUntil(20_000) { rule.onAllNodes(hasContentDescription("chatale-ai options")).fetchSemanticsNodes().isNotEmpty() }
            rule.onNode(hasContentDescription("chatale-ai options")).performClick()
            rule.onNode(hasText("Show repositories")).performClick()
            wait("chatale-app", 20_000)
            snap("repos")
            rule.onNode(hasContentDescription("Back")).performClick()
            rule.onNode(hasContentDescription("Organization, Chatale AI")).performClick()
            rule.onNode(hasText("Plorigo")).performClick()

            rule.waitUntil(20_000) { rule.onAllNodes(hasContentDescription("plorigo options")).fetchSemanticsNodes().isNotEmpty() }
            rule.onNode(hasContentDescription("plorigo options")).performClick()
            wait("Show repositories")
            snap("owner-menu")
            rule.onNode(hasText("Disconnect")).performClick()
            wait("Cancel")
            snap("disconnect")
            rule.onNode(hasText("Cancel")).performClick()

            reopen(control, "unlinked")
            wait("Not linked", 30_000)
            snap("not-linked")
            reopen(control, "suspended")
            wait("Not connected", 30_000)
            snap("not-connected")
            reopen(control, "noorg")
            wait("Cloud belongs to an organization.", 30_000)
            snap("no-org")

            // Closed to the account: back in Settings, the Cloud row goes.
            phase(control, "closed")
            rule.onNode(hasContentDescription("Back")).performClick()
            rule.waitUntil(30_000) { rule.onAllNodes(hasText("Cloud")).fetchSemanticsNodes().isEmpty() }
            snap("settings-closed")
            phase(control, "base")

            args.getString("wainTask")?.let { id ->
                task = SessionKey(server, id)
                rule.waitUntil(30_000) {
                    rule.onAllNodes(hasText("Lost access to", substring = true)).fetchSemanticsNodes().isNotEmpty()
                }
                snap("lost")
            }
        } finally {
            phase(control, "base")
            main.runOnMainSync { store.servers.firstOrNull { it.id == server }?.let { store.removeServer(it) } }
        }
    }

    /** Back out of Cloud and in again, which reads the card afresh. */
    private fun reopen(control: String, name: String) {
        phase(control, name)
        rule.onNode(hasContentDescription("Back")).performClick()
        wait("Cloud")
        rule.onNode(hasText("Cloud")).performClick()
    }

    private fun wait(text: String, timeout: Long = 10_000) =
        rule.waitUntil(timeout) { rule.onAllNodes(hasText(text)).fetchSemanticsNodes().isNotEmpty() }

    private fun phase(control: String, name: String) {
        val c = URL("$control/phase/$name").openConnection() as HttpURLConnection
        try { assertEquals("phase $name", 200, c.responseCode) } finally { c.disconnect() }
    }

    private fun snap(name: String) {
        rule.waitForIdle()
        Thread.sleep(1000)
        val shot = main.uiAutomation.takeScreenshot() ?: return
        val dir = File(main.targetContext.getExternalFilesDir(null), "shots").apply { mkdirs() }
        File(dir, "$name-${args.getString("wainSuffix") ?: "shot"}.png").outputStream().use { shot.compress(Bitmap.CompressFormat.PNG, 100, it) }
    }
}
