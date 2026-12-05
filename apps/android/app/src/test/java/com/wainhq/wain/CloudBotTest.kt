package com.wainhq.wain

import com.wainhq.wain.model.BotItem
import com.wainhq.wain.model.CloudBots
import com.wainhq.wain.model.CloudMachine
import com.wainhq.wain.model.CloudState
import com.wainhq.wain.model.CloudText
import com.wainhq.wain.model.OrgBots
import com.wainhq.wain.model.botItems
import com.wainhq.wain.model.withCloudLine
import com.wainhq.wain.store.CloudBotStep
import com.wainhq.wain.store.cloudBotStepLine
import com.wainhq.wain.wire.AgentEvent
import com.wainhq.wain.wire.Payload
import com.wainhq.wain.wire.Sharing
import com.wainhq.wain.wire.wireJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneOffset

/** A bot on its own Cloud machine (#258): the desktop's `cloudBots.test.ts` cases, on Android. */
class CloudBotTest {
    private fun state(orgs: String, sizes: String = """[{"id":"2cpu-4gb","name":"2 vCPU · 4 GB"},{"id":"4cpu-8gb","name":"4 vCPU · 8 GB"},{"id":"8cpu-16gb","name":"8 vCPU · 16 GB"}]""") =
        wireJson.decodeFromString<CloudState>("""{"signedIn":true,"sizes":$sizes,"defaultSize":"4cpu-8gb","orgs":$orgs}""")

    private val free = """{"id":"o1","name":"Chatale AI","bots":false,"blocked":{"8cpu-16gb":"Plus and up"}}"""
    private val plus = """{"id":"o2","name":"Plorigo","bots":true,"botSize":"2cpu-4gb","blocked":{}}"""

    @Test fun anOrgOffPlusOrProIsRefusedInThePickersWords() {
        val s = state("[$free,$plus]")
        assertEquals("Bots on Cloud need Plus or Pro", CloudBots.refusal(s.orgs!![0]))
        assertNull(CloudBots.refusal(s.orgs!![1]))
        val out = state("""[{"id":"o3","name":"Jango","bots":true,"refused":{"code":"no_credit","message":"Jango is out of Cloud time"}}]""")
        assertEquals("Jango is out of Cloud time", CloudBots.refusal(out.orgs!![0]))
    }

    @Test fun thePayerIsTheFirstOrgThatCanPay() {
        assertEquals("o2", CloudBots.payer(state("[$free,$plus]"))?.id)
        assertNull(CloudBots.payer(state("[$free]")))
    }

    @Test fun cloudShowsOnlyOnASiteWithBotsOnCloud() {
        assertTrue(CloudBots.shown(state("[$free]")))
        assertFalse(CloudBots.shown(state("""[{"id":"o1","name":"Old site"}]""")))
        assertFalse(CloudBots.shown(state("[$plus]", sizes = "[]")))
        assertFalse(CloudBots.shown(null))
        assertFalse(CloudBots.shown(wireJson.decodeFromString<CloudState>("""{"signedIn":false,"orgs":[$plus]}""")))
    }

    @Test fun aBotStartsAtItsOrgsSizeUnlessThePlanStopsIt() {
        val s = state("[$free,$plus]")
        assertEquals("2cpu-4gb", CloudBots.startSize(s, s.orgs!![1]))
        // No size of its own: the default.
        assertEquals("4cpu-8gb", CloudBots.startSize(s, s.orgs!![0]))
        val blocked = state("""[{"id":"o4","name":"Small","bots":true,"botSize":"8cpu-16gb","blocked":{"8cpu-16gb":"Pro"}}]""")
        assertEquals("4cpu-8gb", CloudBots.startSize(blocked, blocked.orgs!![0]))
        val bare = wireJson.decodeFromString<CloudState>("""{"signedIn":true,"sizes":[],"orgs":[{"id":"o5","name":"Bare","bots":true}]}""")
        assertEquals("4cpu-8gb", CloudBots.startSize(bare, bare.orgs!![0]))
    }

    @Test fun cloudLinesAreKnownByTheSitesOwnWords() {
        assertEquals("skipped", CloudBots.lineKind("Skipped: Plorigo is out of Cloud time."))
        assertEquals("waiting", CloudBots.lineKind("Waiting for a free Cloud machine"))
        assertEquals("deletes", CloudBots.lineKind("Plorigo has no Cloud plan or credit. Designer's Cloud machine will be deleted on 31 Jan."))
        assertEquals("deleted", CloudBots.lineKind("Designer's Cloud machine was deleted on 31 Jan: Plorigo had no Cloud plan or credit for 30 days."))
        assertEquals("info", CloudBots.lineKind("Plorigo is on Free. Bots on Cloud need Plus or Pro."))
        assertEquals("info", CloudBots.lineKind("Plorigo is out of Cloud time."))
        assertEquals("info", CloudBots.lineKind("This bot's disk is full. Clear some space."))
        assertNull(CloudBots.lineKind("The model refused that."))
    }

    private fun ev(id: String, payload: String, session: String = "s") =
        AgentEvent.decode(wireJson.parseToJsonElement("""{"id":"$id","sessionId":"$session","ts":"2026-12-30T09:00:00Z","subagent":null,"payload":$payload}"""))!!

    @Test fun aRoutineRunDrawsItsPromptOnceAndTheReplyPlain() {
        fun run(id: String) = ev(id, """{"type":"user_message","text":"report","from":{"sessionId":"run-1","title":"Morning check","routine":true,"prompt":"Check yesterday's merged PRs."}}""")
        val items = botItems(listOf(
            run("r1"), ev("a1", """{"type":"assistant_text","text":"Both match."}"""),
            run("r2"), ev("a2", """{"type":"assistant_text","text":"Still fine."}"""),
        ), routineRuns = setOf("run-1"))
        assertEquals(listOf(BotItem.Routine("r1", "Morning check", "Check yesterday's merged PRs.", "2026-12-30T09:00:00Z")), items.filterIsInstance<BotItem.Routine>())
        assertEquals(listOf(null, null), items.filterIsInstance<BotItem.Assistant>().map { it.routine })
    }

    @Test fun aSkippedRoutineDrawsItsPromptAboveTheLine() {
        val e = ev("n1", """{"type":"notice","text":"Skipped: Plorigo is out of Cloud time.","routine":{"name":"Morning check","prompt":"Check PRs."}}""")
        assertEquals(Payload.Notice("Skipped: Plorigo is out of Cloud time.", com.wainhq.wain.wire.RoutineNote("Morning check", "Check PRs.")), e.payload)
        val items = botItems(listOf(e, ev("n2", """{"type":"notice","text":"The model refused that."}""")))
        assertEquals(BotItem.Routine("n1:routine", "Morning check", "Check PRs.", e.ts), items[0])
        assertEquals("skipped", (items[1] as BotItem.Line).kind)
        assertNull((items[2] as BotItem.Line).kind)
    }

    private fun machine(json: String) = wireJson.decodeFromString<CloudMachine>(json)

    @Test fun theListingsLineGoesAtTheFootOnlyWhereTheLogDoesntEndOnIt() {
        val gone = "Designer's Cloud machine was deleted on 31 Jan: Plorigo had no Cloud plan or credit for 30 days."
        val m = machine("""{"id":"m1","phase":"deleted","deletedAt":"2027-01-31T00:00:00Z","org":{"id":"o2","name":"Plorigo"},"bot":{"name":"Designer","line":{"kind":"deleted","text":"$gone"}}}""")
        val foot = withCloudLine(emptyList(), m).single() as BotItem.Line
        assertEquals("deleted", foot.kind)
        assertEquals("2027-01-31T00:00:00Z", foot.ts)
        val logged = botItems(listOf(ev("n1", """{"type":"notice","text":"$gone"}""")))
        assertEquals(1, withCloudLine(logged, m).size)
        assertEquals(0, withCloudLine(emptyList(), machine("""{"id":"m2","phase":"awake","bot":{"name":"Docs"}}""")).size)
        assertEquals(0, withCloudLine(emptyList(), null).size)
    }

    @Test fun aBotsMachineHasNoTaskNoticeAndItsHeaderNamesItsOrg() {
        val m = machine("""{"id":"m1","phase":"saved","deletesAt":"2027-01-31T00:00:00Z","org":{"id":"o2","name":"Plorigo"},"bot":{"name":"Designer"}}""")
        assertNull(CloudText.notice(m, ZoneOffset.UTC))
        assertEquals("Cloud · Plorigo", CloudBots.subtitle(m))
        assertEquals("No Cloud machine", CloudBots.subtitle(m.copy(phase = "deleted")))
        assertEquals("No Cloud machine", CloudBots.subtitle(machine("""{"id":"m1","phase":"paused","bot":{"line":{"kind":"deleted","text":"x"}}}""")))
        assertEquals("Cloud", CloudBots.subtitle(null))
    }

    @Test fun theBotsCardSaysStateHoursAndCostInWholeHours() {
        val card = wireJson.decodeFromString<OrgBots>("""{"defaultSize":"4cpu-8gb","manage":true,"since":"2026-12-01T00:00:00Z","bots":[
            {"id":"m1","name":"Designer","size":"4cpu-8gb","phase":"awake","seconds":113400,"cents":310,"mine":true},
            {"id":"m2","name":"Docs","size":"2cpu-4gb","phase":"paused","pausedFor":"idle","seconds":45000,"cents":60,"mine":false,
             "line":{"kind":"deletes","text":"Plorigo has no Cloud plan or credit. Docs's Cloud machine will be deleted on 31 Jan."}},
            {"id":"m3","name":"Old","size":"2cpu-4gb","phase":"paused","seconds":0,"cents":0,"line":{"kind":"deleted","text":"gone"}},
            {"id":"m4","name":"Quiet","size":"2cpu-4gb","phase":"paused","line":{"kind":"skipped","text":"Skipped: x"}}]}""")
        val (designer, docs, old, quiet) = card.bots
        assertEquals("Awake · 4 vCPU · 8 GB", CloudBots.state(designer))
        assertEquals("31 h · $3.10", CloudBots.spend(designer))
        assertEquals("12 h · $0.60", CloudBots.spend(docs))
        assertEquals("Paused · 2 vCPU · 4 GB", CloudBots.state(docs))
        assertEquals("No Cloud machine", CloudBots.state(old))
        assertNull(CloudBots.phase(old))
        assertEquals("deletes", CloudBots.rowLine(docs)?.kind)
        assertEquals("deleted", CloudBots.rowLine(old)?.kind)
        assertNull(CloudBots.rowLine(quiet))
        // Midnight UTC on the 1st is still December west of UTC.
        assertEquals("December", CloudBots.month(card.since))
        assertNull(CloudBots.month(null))
    }

    @Test fun aSharedMachineSaysWhetherItIsABots() {
        val s = wireJson.decodeFromString<Sharing>("""{"on":true,"machines":[{"id":"r1","name":"Designer","cloud":"m1","bot":true},{"id":"r2","name":"Fix login","cloud":"m2"}]}""")
        assertEquals(listOf(true, false), s.machines.map { it.bot })
    }

    @Test fun newBotsLineNamesEachStep() {
        assertEquals("Making Designer's machine", cloudBotStepLine(CloudBotStep.Machine, "Designer", "claude_code"))
        assertEquals("Copying its instructions and memory", cloudBotStepLine(CloudBotStep.Copy, "Designer", "claude_code"))
        assertEquals("Starting Claude Code", cloudBotStepLine(CloudBotStep.Agent, "Designer", "claude_code"))
    }
}
