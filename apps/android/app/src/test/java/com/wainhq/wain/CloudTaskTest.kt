package com.wainhq.wain

import com.wainhq.wain.model.BoatState
import com.wainhq.wain.model.BoatTask
import com.wainhq.wain.model.CloudMachine
import com.wainhq.wain.model.CloudRow
import com.wainhq.wain.model.CloudSize
import com.wainhq.wain.model.CloudState
import com.wainhq.wain.model.CloudStepEvent
import com.wainhq.wain.model.CloudText
import com.wainhq.wain.store.CloudStart
import com.wainhq.wain.wire.Sharing
import com.wainhq.wain.wire.wireJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.ZoneOffset

/** Wain Cloud's words and rules on Android (#256), the same cases as iOS's CloudTests. */
class CloudTaskTest {
    private fun state(json: String) = wireJson.decodeFromString<CloudState>(json)

    private val orgs = """
    "orgs": [
      {"id": "o1", "slug": "plorigo", "name": "Plorigo", "plan": {"id": "plus", "name": "Plus"}, "trial": {"open": false, "on": false},
       "leftCents": 3120, "blocked": {}, "refused": null},
      {"id": "o2", "slug": "chatale", "name": "Chatale AI", "plan": {"id": "free", "name": "Free"}, "trial": {"open": false, "on": true},
       "leftCents": 90, "blocked": {"8cpu-16gb": "Plus and up"}, "refused": null}
    ]
    """

    private fun cloud(repo: String = "null") = state("""
        {"signedIn": true, "sizes": [{"id": "2cpu-4gb", "name": "2 vCPU · 4 GB"}, {"id": "4cpu-8gb", "name": "4 vCPU · 8 GB"}],
         "defaultSize": "4cpu-8gb", "lastSize": null, $orgs, "repo": $repo}
    """)

    @Test fun cloudRowShowsThePayersBalance() {
        val s = cloud("""{"slug": "plorigo/wain", "orgIds": ["o1"], "payer": null, "refused": null}""")
        assertEquals(CloudRow("Plorigo · $31.20 left", greyed = false, connect = false, org = s.orgs!![0]), CloudText.row(s, null))
    }

    /** The four greyed reasons take the balance's place; only a repo no org holds offers Connect GitHub. */
    @Test fun greyedRowsSayWhy() {
        val noOrg = cloud("""{"slug": "plorigo/wain", "orgIds": [], "refused": {"code": "no_org", "message": "Connect plorigo's GitHub to use Cloud."}}""")
        assertEquals(CloudRow("Connect plorigo's GitHub to use Cloud.", greyed = true, connect = true, org = null), CloudText.row(noOrg, null))
        for ((code, line) in listOf("no_plan" to "No plan on Side Projects", "out_of_time" to "Plorigo is out of Cloud time",
            "machine_cap" to "Plorigo has 10 of 10 Cloud machines awake.")) {
            val s = state("""
                {"signedIn": true, "orgs": [{"id": "o1", "name": "Plorigo", "leftCents": 0, "refused": {"code": "$code", "message": "$line"}}],
                 "repo": {"slug": "plorigo/wain", "orgIds": ["o1"]}}
            """)
            val row = CloudText.row(s, null)!!
            assertEquals(line, row.line)
            assertTrue(row.greyed)
            assertFalse(row.connect)
        }
    }

    @Test fun noRowWithoutAnAccountOrOrg() {
        assertNull(CloudText.row(state("""{"signedIn": false, "orgs": []}"""), null))
        assertNull(CloudText.row(state("""{"signedIn": true, "orgs": []}"""), null))
        assertNull(CloudText.row(null, null))
    }

    @Test fun twoOrgsAskOnceThenThePickOrTheRememberedOnePays() {
        val both = cloud("""{"slug": "plorigo/wain", "orgIds": ["o1", "o2"], "payer": null}""")
        assertTrue(CloudText.asksPayer(both, null))
        assertNull(CloudText.payer(both, null))
        assertEquals("Chatale AI", CloudText.payer(both, "o2")?.name)
        assertFalse(CloudText.asksPayer(both, "o2"))

        val remembered = cloud("""{"slug": "plorigo/wain", "orgIds": ["o1", "o2"], "payer": "o2"}""")
        assertFalse(CloudText.asksPayer(remembered, null))
        assertEquals("o2", CloudText.payer(remembered, null)?.id)
        // A pick of an org that doesn't hold the repo never pays for it.
        assertEquals("o1", CloudText.payer(cloud("""{"slug": "plorigo/wain", "orgIds": ["o1"]}"""), "o2")?.id)
    }

    @Test fun payerPageLines() {
        val s = cloud()
        assertEquals("Plus · $31.20 left", CloudText.badge(s.orgs!![0]))
        assertEquals("Free trial · $0.90 left", CloudText.badge(s.orgs!![1]))
        assertEquals("two", CloudText.count(2))
        assertEquals("12", CloudText.count(12))
    }


    @Test fun sizeNames() {
        assertEquals("4 vCPU · 8 GB", CloudText.sizeName("4cpu-8gb", listOf(CloudSize("4cpu-8gb", "4 vCPU · 8 GB"))))
        assertEquals("8 vCPU · 16 GB", CloudText.sizeName("8cpu-16gb"))
        assertEquals("huge", CloudText.sizeName("huge"))
        assertNull(CloudText.sizeName(null))
    }

    @Test fun stepsMoveOnAndAFailureKeepsItsLine() {
        val start = CloudStart("s1", "srv", "plorigo/wain", null, "4cpu-8gb", "Fix the login redirect loop\nand open a PR.", "claude_code", emptyArray())
        assertEquals("Fix the login redirect loop", start.title)
        assertEquals(listOf("Making the machine", "Cloning plorigo/wain", "Starting Claude Code"), CloudStart.Step.entries.map(start::label))
        start.heard(CloudStepEvent("s1", "clone", "running"))
        assertEquals("a later step running means the earlier one is done", CloudStart.StepState.Done, start.state(CloudStart.Step.Machine))
        assertEquals(CloudStart.StepState.Running, start.state(CloudStart.Step.Clone))
        assertEquals(CloudStart.Step.Clone, start.current)
        start.heard(CloudStepEvent("s1", "clone", "failed", "Cloud is busy. Try again in a minute."))
        assertEquals(CloudStart.StepState.Failed, start.state(CloudStart.Step.Clone))
        assertEquals("Cloud is busy. Try again in a minute.", start.failure)
        assertEquals(CloudStart.StepState.Waiting, start.state(CloudStart.Step.Agent))
    }

    private fun machine(fields: String) = wireJson.decodeFromString<CloudMachine>(
        """{"id": "m1", "repo": "plorigo/wain", "size": "8cpu-16gb", "org": {"id": "o1", "name": "Plorigo"}, $fields}""",
    )

    @Test fun machineStateWords() {
        assertEquals("Awake", CloudText.state(machine(""""phase": "awake", "state": "running"""")))
        assertEquals("Starting", CloudText.state(machine(""""phase": "awake", "state": "starting"""")))
        assertEquals("Paused", CloudText.state(machine(""""phase": "paused", "pausedFor": "idle"""")))
        assertEquals("Paused: out of Cloud time", CloudText.state(machine(""""phase": "paused", "pausedFor": "no_credit"""")))
        assertEquals("Saved", CloudText.state(machine(""""phase": "saved"""")))
        assertEquals("Restoring", CloudText.state(machine(""""phase": "saved""""), "Restoring"))
        assertEquals("Starting", CloudText.state(null))
    }

    /** Counted on from the read while awake; held still once paused. */
    @Test fun spendCountsOnWhileAwake() {
        val read = 1_800_000_000_000L
        val awake = machine(""""phase": "awake", "state": "running", "seconds": 7800, "cents": 43, "perHourCents": 20""")
        assertEquals("Awake 2 h 10 min · $0.43", CloudText.spend(awake, read, read))
        assertEquals("Awake 2 h 40 min · $0.53", CloudText.spend(awake, read, read + 1_800_000))
        val paused = machine(""""phase": "paused", "seconds": 40, "cents": 1, "perHourCents": null""")
        assertEquals("Awake 40 s · $0.01", CloudText.spend(paused, read, read + 600_000))
    }

    @Test fun savedAndDeletedNotices() {
        val utc = ZoneOffset.UTC
        val saved = machine(""""phase": "saved", "deletesAt": "2027-01-31T12:00:00.000Z"""")
        assertEquals("Plorigo has no Cloud plan or credit. This task will be deleted on 31 Jan.", CloudText.notice(saved, utc)?.line)
        assertEquals(false, CloudText.notice(saved, utc)?.deleted)
        val deleted = machine(""""phase": "deleted", "deletedAt": "2027-01-31T12:00:00.000Z", "deletedFor": "lapsed"""")
        assertEquals("Deleted on 31 Jan: Plorigo had no Cloud plan or credit for 30 days.", CloudText.notice(deleted, utc)?.line)
        assertEquals(true, CloudText.notice(deleted, utc)?.deleted)
        assertNull("no notice before the 7-day warning", CloudText.notice(machine(""""phase": "saved""""), utc))
    }

    /** `machines_shared` marks a Cloud task's machine; an older server's entry carries none. */
    @Test fun sharedMachineCarriesItsCloudId() {
        val shared = wireJson.decodeFromString<Sharing.Machine>("""{"id": "a", "name": "plorigo/wain", "cloud": "m1"}""")
        assertEquals("m1", shared.cloud)
        assertNull(wireJson.decodeFromString<Sharing.Machine>("""{"id": "b", "name": "vps"}""").cloud)
    }

    // Your Boat (#260), the same cases as iOS's CloudTaskTests.

    private fun boat(account: String, available: Boolean = true) = wireJson.decodeFromString<BoatState>(
        """{"signIn": true, "available": $available, "terms": {"version": "2026-12-04", "accepted": true}, "boat": $account}""",
    )

    private val connected = """
    {"way": "key", "account": {"id": "usr_1", "name": "plorigo-boat"}, "broken": null, "unreachable": false,
     "sizes": ["2cpu-4gb", "4cpu-8gb"], "tasks": []}
    """

    /** Settings' Boat row says who it is, why it broke, or that Boat didn't answer. */
    @Test fun boatDetail() {
        assertEquals("Not connected", CloudText.boatDetail(null))
        assertEquals("Connected as plorigo-boat", CloudText.boatDetail(boat(connected).boat))
        val quiet = connected.replace(""""unreachable": false""", """"unreachable": true""")
        assertEquals("Connected as plorigo-boat · Couldn't reach Boat", CloudText.boatDetail(boat(quiet).boat))
        val broken = connected.replace(""""broken": null""", """"broken": {"reason": "key_refused", "message": "Boat refused the key. It may have been revoked."}""")
        assertEquals("Boat refused the key. It may have been revoked.", CloudText.boatDetail(boat(broken).boat))
        assertEquals("1 task has its machine on your Boat.\nFix it\n\n" + CloudText.REMOVE_ONLY,
            com.wainhq.wain.ui.CloudText.removeBoat(listOf(BoatTask("m1", "plorigo/wain", "Fix it", "paused"))))
    }

    /** Billed by Boat whatever the org's plan or credit; hidden with no Boat, Boat off on the site, or a repo no org holds; greyed with Fix only where connecting again helps. */
    @Test fun boatRow() {
        val s = cloud("""{"slug": "plorigo/wain", "orgIds": ["o2"], "payer": null, "refused": null}""")
        val row = CloudText.boatRow(boat(connected), s)!!
        assertEquals(listOf("Billed by Boat", "Chatale AI"), listOf(row.line, row.org?.name))
        assertEquals(listOf(false, false), listOf(row.greyed, row.fix))
        assertNull(CloudText.boatRow(boat("null"), s))
        assertNull(CloudText.boatRow(boat(connected, available = false), s))
        assertNull(CloudText.boatRow(boat(connected), cloud("""{"slug": "x/y", "orgIds": [], "refused": {"code": "no_org", "message": "m"}}""")))
        assertNotNull("no repo picked yet still shows the row", CloudText.boatRow(boat(connected), cloud()))

        val broken = connected.replace(""""broken": null""", """"broken": {"reason": "sign_in_ended", "message": "Your Boat sign-in ended."}""")
        val fix = CloudText.boatRow(boat(broken), s)!!
        assertEquals("Your Boat sign-in ended.", fix.line)
        assertEquals(listOf(true, true), listOf(fix.greyed, fix.fix))
        val quiet = CloudText.boatRow(boat(connected.replace(""""unreachable": false""", """"unreachable": true""")), s)!!
        assertEquals("Couldn't reach Boat", quiet.line)
        assertEquals(listOf(true, false), listOf(quiet.greyed, quiet.fix))
    }

    /** The terms step's title, and the line Not now leaves: changed only for someone already connected. */
    @Test fun boatTerms() {
        val open = """{"signIn": true, "available": true, "terms": {"version": "2026-12-04", "accepted": false,
            "url": "https://www.wainhq.com/docs/reference/cloud-terms", "changes": "https://www.wainhq.com/docs/reference/cloud-terms#changes"}, "boat": """
        val first = wireJson.decodeFromString<BoatState>(open + "null}")
        assertEquals("https://www.wainhq.com/docs/reference/cloud-terms#changes", first.terms?.changes)
        assertEquals(false, CloudText.renewsTerms(first))
        assertEquals("Accept the Cloud terms", CloudText.termsTitle(first))
        val renew = wireJson.decodeFromString<BoatState>(open + connected + "}")
        assertEquals(true, CloudText.renewsTerms(renew))
        assertEquals("The Cloud terms changed", CloudText.termsTitle(renew))
        assertEquals(false, CloudText.renewsTerms(boat(connected)))
        assertEquals(false, CloudText.renewsTerms(null))
        assertNull("a site from before the links sends none", boat("null").terms?.url)

        assertEquals("Not connected · Cloud terms not accepted", CloudText.boatDetail(null, declined = true))
        assertEquals("Connected as plorigo-boat · Cloud terms not accepted", CloudText.boatDetail(renew.boat, declined = true))
        val broken = connected.replace(""""broken": null""", """"broken": {"reason": "key_refused", "message": "Boat refused the key. It may have been revoked."}""")
        assertEquals("Boat refused the key. It may have been revoked.", CloudText.boatDetail(boat(broken).boat, declined = true))
    }

    /** The last size picked on the Boat where Boat still offers it, else Cloud's default, else the first. */
    @Test fun boatStartingSize() {
        val s = state("""{"signedIn": true, "defaultSize": "4cpu-8gb", "lastBoatSize": "8cpu-16gb"}""")
        assertEquals("8cpu-16gb", CloudText.boatSize(s, listOf("2cpu-4gb", "8cpu-16gb")))
        assertEquals("4cpu-8gb", CloudText.boatSize(s, listOf("2cpu-4gb", "4cpu-8gb")))
        assertEquals("2cpu-4gb", CloudText.boatSize(s, listOf("2cpu-4gb")))
    }

    /** A machine on the Boat shows no cost, and why it can't be reached once removed. */
    @Test fun boatMachineWords() {
        val read = 1_800_000_000_000L
        val awake = machine(""""phase": "awake", "state": "running", "host": "boat", "seconds": 7800, "cents": null""")
        assertEquals("Awake 2 h 11 min", CloudText.spend(awake, read, read + 60_000))
        assertEquals("Wakes on your next message", CloudText.spend(machine(""""phase": "paused", "host": "boat""""), read, read))
        val gone = machine(""""phase": "paused", "host": "boat", "unreachable": {"code": "boat_not_connected", "message": "Can't reach your Boat."}""")
        assertEquals("Can't reach", CloudText.state(gone))
        assertEquals("Can't reach your Boat.", CloudText.spend(gone, read, read))
    }
}
