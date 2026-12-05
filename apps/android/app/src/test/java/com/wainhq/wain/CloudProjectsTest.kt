package com.wainhq.wain

import com.wainhq.wain.ui.BaseNoticeTarget
import com.wainhq.wain.ui.CloudActivity
import com.wainhq.wain.ui.CloudDetected
import com.wainhq.wain.ui.CloudProject
import com.wainhq.wain.ui.CloudProjectRows
import com.wainhq.wain.ui.CloudRepoProjects
import com.wainhq.wain.ui.ProjectText
import com.wainhq.wain.wire.decodeOrNull
import com.wainhq.wain.wire.wireJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

/** Settings › Cloud › Projects (#259): the site's answers, each state's words, and New task's no-base notice. The desktop's cases. */
class CloudProjectsTest {
    private inline fun <reified T> decode(json: String): T = decodeOrNull<T>(wireJson.parseToJsonElement(json))!!

    private val base = """{"buildId":"b0","builtAt":"2026-12-03T12:00:00Z","commit":"abc","seconds":372}"""
    private val steps = """[
        {"kind":"start","name":"Start the machine","app":null,"state":"done","ms":12000,"log":[]},
        {"kind":"install","name":"Install","app":null,"state":"done","ms":100000,"log":[]},
        {"kind":"build","name":"Build web","app":"web","state":"running","ms":null,"log":["> next build"]},
        {"kind":"test","name":"Test web","app":"web","state":"waiting","ms":null,"log":[]},
        {"kind":"save","name":"Save the base","app":null,"state":"waiting","ms":null,"log":[]}]"""

    private fun build(status: String, at: String = "2", reason: String = "null", steps: String = this.steps) =
        """{"id":"b1","status":"$status","saving":false,"steps":$steps,"at":$at,"reason":$reason,"commit":null,
            "startedBy":null,"startedAt":"2026-12-03T10:00:00Z","endedAt":null,"seconds":240}"""

    private fun project(state: String, base: String = "null", build: String = "null") = decode<CloudProject>(
        """{"id":"p1","organizationId":"o1","repo":"plorigo/wain","branch":"main","env":[{"name":"STRIPE_SECRET_KEY"}],
            "runtime":[{"tool":"node","version":"22"}],"install":"pnpm install","apps":[],"detected":["runtime"],"canEdit":true,
            "setupAt":"2026-12-03T10:00:00Z","state":"$state","base":$base,"build":$build,"activity":[],"later":1}""",
    )

    @Test fun baseCardSaysEachStateAsTheBoardsDo() {
        val ready = project("ready", base)
        assertEquals(listOf("Ready", "Built 3 Dec from main · 6 min"), listOf(ProjectText.stateTitle(ready), ProjectText.baseLine(ready)))
        assertEquals("The setup changed since the last build. Built 3 Dec from main · 6 min", ProjectText.baseLine(project("out_of_date", base)))
        val building = project("building", build = build("building"))
        assertEquals(listOf("Building", "Step 3 of 5 · Build web"), listOf(ProjectText.stateTitle(building), ProjectText.baseLine(building)))
        assertEquals("No base yet", ProjectText.baseLine(project("not_built")))
        assertEquals(listOf("> next build"), building.build?.steps?.get(2)?.log)
    }

    @Test fun failedNamesItsStepOrTheSitesReason() {
        val two = """[{"kind":"start","name":"Start the machine","app":null,"state":"done","ms":1000,"log":[]},
            {"kind":"test","name":"Test api","app":"api","state":"failed","ms":2000,"log":[]}]"""
        val failed = project("failed", build = build("failed", "1", steps = two))
        assertEquals("Failed at Test api", ProjectText.stateTitle(failed))
        assertEquals("3 Dec from main · after 4 min", ProjectText.baseLine(failed))
        val stalled = project("failed", build = build("failed", "null", "\"No progress for an hour, so the build stopped.\""))
        assertEquals(listOf("Failed", "No progress for an hour, so the build stopped."), listOf(ProjectText.stateTitle(stalled), ProjectText.baseLine(stalled)))
    }

    @Test fun stoppedSaysTheSitesWordsAndWhereItStopped() {
        val stopped = project("stopped", build = build("stopped", reason = "\"Stopped: Plorigo is out of Cloud time.\""))
        assertEquals(listOf("Stopped: Plorigo is out of Cloud time.", "At step 3 of 5 · Build web"), listOf(ProjectText.stateTitle(stopped), ProjectText.baseLine(stopped)))
    }

    @Test fun times() {
        assertEquals(listOf("12 s", "1 min 40 s", "2 min"), listOf(12_000.0, 100_000.0, 120_000.0).map(ProjectText::stepTime))
        assertEquals(listOf("40 s", "6 min", "1 h 5 min"), listOf(40.0, 372.0, 3900.0).map(ProjectText::buildTime))
    }

    @Test fun projectsRows() {
        val rows = decode<CloudProjectRows>("""{"projects":[
            {"id":"a","repo":"plorigo/wain","state":"ready","builtAt":"2026-12-03T12:00:00Z","seconds":372,"step":null},
            {"id":"b","repo":"plorigo/site","state":"building","builtAt":null,"seconds":null,"step":{"at":2,"of":5,"name":"Build web"}},
            {"id":"c","repo":"plorigo/infra","state":"not_built","builtAt":null,"seconds":null,"step":null},
            {"id":"d","repo":"plorigo/app","state":"failed","builtAt":null,"seconds":null,"step":{"at":3,"of":5,"name":"Test api"}}]}""")
        assertEquals(
            listOf("Ready · Built 3 Dec · 6 min", "Building · Step 3 of 5 · Build web", "No base yet", "Failed · At Test api"),
            rows.projects.map(ProjectText::rowSummary),
        )
    }

    @Test fun detectAgainsChanges() {
        val offer = decode<CloudDetected>("""{"changes":[
            {"part":"runtime","from":[{"tool":"node","version":"22"},{"tool":"pnpm","version":"10"},{"tool":"go","version":"1.24"}],
                              "to":[{"tool":"node","version":"24"},{"tool":"pnpm","version":"10"},{"tool":"rust","version":"stable"}]},
            {"part":"apps","from":[{"name":"web","path":"apps/web","build":"pnpm build","test":"pnpm test","enabled":true}],
                           "to":[{"name":"web","path":"apps/web","build":"pnpm build","test":"pnpm test --run","enabled":true},
                                 {"name":"cli","path":".","build":"cargo build","test":"","enabled":true}]},
            {"part":"env","from":["A","B"],"to":["B","C"]}],
            "kept":["install"],"branch":"main",
            "project":{"id":"p1","repo":"plorigo/wain","branch":"main","env":[],"runtime":[],"install":"","apps":[],"detected":[],"state":"ready"}}""")
        assertEquals("Detect again found 3 changes", ProjectText.detectTitle(offer))
        assertEquals(
            listOf(
                listOf("Node.js 22 → 24", "New: Rust stable", "No longer found: Go"),
                listOf("web's Test command: pnpm test --run", "New app: cli"),
                listOf("New: C", "No longer listed: A"),
            ),
            offer.changes.map(ProjectText::changeLines),
        )
        assertEquals("Install was edited, so it stays.", ProjectText.kept("install"))
        assertEquals("Apps were edited, so they stay.", ProjectText.kept("apps"))
    }

    @Test fun theRestOfThePage() {
        assertEquals(listOf("24", "22", "20", "18", ""), ProjectText.versionChoices("node", "22"))
        assertEquals(listOf("22.19.0", "24", "22", "20", "18", ""), ProjectText.versionChoices("node", "22.19.0"))
        assertEquals("Default", ProjectText.version(""))
        assertEquals(listOf(ProjectText.Tone.Echo, ProjectText.Tone.Bad, ProjectText.Tone.Plain), listOf("> next build", "✗ src/paywall.test.ts", "Compiled").map(ProjectText::tone))
        val now = Instant.parse("2026-12-05T12:00:00Z")
        assertEquals(listOf("now", "2h", "1d"), listOf("2026-12-05T11:59:30Z", "2026-12-05T10:00:00Z", "2026-12-04T11:00:00.000Z").map { ProjectText.ago(it, now) })
        assertTrue(ProjectText.envNameOk("STRIPE_SECRET_KEY"))
        assertFalse(ProjectText.envNameOk("1BAD"))
        assertFalse(ProjectText.envNameOk("HAS SPACE"))
    }

    @Test fun activityByFirstNameAndReadOnly() {
        assertEquals("Ismat revealed STRIPE_SECRET_KEY",
            ProjectText.activity(decode<CloudActivity>("""{"who":{"id":"u","name":"Ismat Babirli"},"action":"reveal","names":["STRIPE_SECRET_KEY"],"at":""}""")))
        assertEquals("Someone saved A, B", ProjectText.activity(decode<CloudActivity>("""{"who":null,"action":"set","names":["A","B"],"at":""}""")))
        val p = decode<CloudProject>("""{"id":"p1","repo":"plorigo/wain","branch":"main","env":[],"runtime":[],"install":"","apps":[],"detected":[],"canEdit":false,"state":"ready"}""")
        assertFalse(p.canEdit)
        assertTrue(decode<CloudProject>("""{"id":"p1","repo":"plorigo/wain","state":"ready"}""").canEdit)
        assertEquals("Only someone who can push to plorigo/wain can change its setup, build its base or see its values.", ProjectText.readOnly("plorigo/wain"))
    }

    @Test fun noBaseNotice() {
        fun answer(vararg projects: String) = decode<CloudRepoProjects>(
            """{"repo":"plorigo/wain","orgs":[${projects.mapIndexed { i, p -> """{"id":"o$i","name":"Org $i","project":$p}""" }.joinToString(",")}]}""",
        )
        val unbuilt = """{"id":"p1","state":"not_built","hasBase":false}"""
        val built = """{"id":"p1","state":"ready","hasBase":true}"""
        assertEquals(BaseNoticeTarget("o0", null), ProjectText.baseNotice(answer("null"), null))
        assertEquals(BaseNoticeTarget("o1", "p1"), ProjectText.baseNotice(answer("null", unbuilt), null))
        assertNull(ProjectText.baseNotice(answer(built), null))
        assertNull("no org can run it at all", ProjectText.baseNotice(answer(), null))
        // Only the org that pays, where New task knows it.
        assertEquals(BaseNoticeTarget("o1", null), ProjectText.baseNotice(answer(built, "null"), "o1"))
        assertNull(ProjectText.baseNotice(answer(built, "null"), "o0"))
        assertEquals("plorigo/wain has no base yet.", ProjectText.noticeTitle("plorigo/wain"))
    }
}
