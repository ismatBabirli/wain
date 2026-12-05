package com.wainhq.wain

import com.wainhq.wain.model.CloudBilling
import com.wainhq.wain.model.CloudMachine
import com.wainhq.wain.model.CloudState
import com.wainhq.wain.model.CloudText
import com.wainhq.wain.wire.wireJson
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.time.Instant
import java.util.TimeZone

/** Settings → Cloud's Plan, Usage and Biggest spenders cards (#255): the same cases as iOS's CloudBillingTests. */
class CloudBillingTest {
    private lateinit var zone: TimeZone

    // Dates sit at noon UTC; pinning the zone keeps a run abroad on the same day.
    @Before fun pin() { zone = TimeZone.getDefault(); TimeZone.setDefault(TimeZone.getTimeZone("UTC")) }
    @After fun unpin() = TimeZone.setDefault(zone)

    private fun at(iso: String) = Instant.parse(iso)

    private fun summary(fields: String) =
        wireJson.decodeFromString<CloudBilling>("""{"organization":{"id":"o1","name":"Plorigo"},$fields}""")

    @Test fun plusReadsAsTheBoard() {
        val s = summary("""
            "plan":{"id":"plus","name":"Plus","priceCents":2000},"status":"active",
            "period":{"start":"2026-12-01T00:00:00.000Z","end":"2027-01-01T00:00:00.000Z"},
            "renewsAt":"2027-01-01T12:00:00.000Z","endsAt":null,"nextPlan":null,
            "includedCents":2000,"includedUsedCents":1380,"creditCents":2500,"leftCents":3120,
            "left":"$31.20 left · about 312 hours at 4 vCPU","trial":{"open":false,"on":false,"cents":500},
            "awakeCap":10,"warning":null,"deletesAt":null,"lapsedAt":null,"ended":null,"usage":null,"manage":true,"later":1
        """)
        val now = at("2026-12-04T12:00:00.000Z")
        assertFalse(CloudText.noPlan(s))
        assertNull(CloudText.strip(s, now))
        assertEquals("Renews 1 Jan", CloudText.planDetail(s, now))
        assertEquals(CloudText.Meter("$31.20 left", "about 312 hours at 4 vCPU", 0.69, "normal", "$13.80 of $20.00 used", "$25.00 credit"), CloudText.meter(s))
        assertEquals(emptyList<String>(), CloudText.planInfo(s, now))
    }

    @Test fun trialAtEightyPercent() {
        val s = summary("""
            "plan":{"id":"free","name":"Free","priceCents":0},"includedCents":0,"includedUsedCents":0,"creditCents":90,"leftCents":90,
            "left":"$0.90 left · about 9 hours at 4 vCPU","trial":{"open":false,"on":true,"cents":500},
            "warning":{"kind":"low","text":"Chatale AI has used 80% of its Cloud time this month: $0.90 left, about 9 hours at 4 vCPU."}
        """)
        assertEquals("On the $5 trial", CloudText.planDetail(s))
        val strip = CloudText.strip(s)!!
        assertEquals(CloudText.StripTone.Warn, strip.tone)
        assertEquals("Chatale AI has used 80% of its Cloud time this month: $0.90 left, about 9 hours at 4 vCPU.", strip.text)
        val m = CloudText.meter(s)
        assertEquals(0.82, m.used!!, 0.0001)
        assertEquals(listOf("$0.90 left", "about 9 hours at 4 vCPU", "$4.10 of $5.00 used", "warn"), listOf(m.amount, m.hours, m.start, m.tone))
        assertNull(m.end)
    }

    @Test fun outOfTimePausesInRed() {
        val s = summary("""
            "plan":{"id":"plus","name":"Plus","priceCents":2000},"renewsAt":"2027-01-01T12:00:00.000Z",
            "includedCents":2000,"includedUsedCents":2000,"creditCents":0,"leftCents":0,"left":"$0.00 left · about 0 hours at 4 vCPU",
            "warning":{"kind":"out","text":"Plorigo is out of Cloud time. Its Cloud machines are paused."}
        """)
        assertEquals(CloudText.StripTone.Out, CloudText.strip(s)?.tone)
        assertEquals(CloudText.Meter("$0.00 left", null, 1.0, "out", "$20.00 of $20.00 used", null), CloudText.meter(s))
    }

    @Test fun deletionWarnsAWeekAndADayBeforeWithNoBuyingWords() {
        val s = summary("""
            "plan":{"id":"free","name":"Free","priceCents":0},"includedCents":0,"creditCents":0,"leftCents":0,"left":"$0.00 left · about 0 hours at 4 vCPU",
            "warning":{"kind":"out","text":"Plorigo is out of Cloud time. Its Cloud machines are paused."},
            "deletesAt":"2027-01-31T12:00:00.000Z","ended":{"plan":"Plus","at":"2027-01-01T12:00:00.000Z"}
        """)
        val week = CloudText.strip(s, at("2027-01-24T13:00:00.000Z"))!!
        assertEquals("Plorigo's saved Cloud tasks, bots on Cloud and project setups will be deleted on 31 Jan.", week.text)
        val day = CloudText.strip(s, at("2027-01-30T13:00:00.000Z"))!!
        assertEquals("Tomorrow, 31 Jan, Plorigo's saved Cloud tasks, bots on Cloud and project setups will be deleted.", day.text)
        for (text in listOf(week.text, day.text)) {
            for (word in listOf("$", "credit", "plan", "wainhq", "buy")) assertFalse("$word in $text", text.contains(word))
        }
        // Before the last week, $0 says itself.
        assertEquals(CloudText.StripTone.Out, CloudText.strip(s, at("2027-01-10T12:00:00.000Z"))?.tone)
        assertEquals("Plus ended 1 Jan", CloudText.planDetail(s, at("2027-01-24T13:00:00.000Z")))
        assertEquals(CloudText.Meter("$0.00 left", null, null, "out", "No credit", null), CloudText.meter(s))
    }

    @Test fun afterDeletionAndNoPlan() {
        val gone = summary("""
            "plan":{"id":"free","name":"Free"},"creditCents":0,"leftCents":0,"left":"$0.00 left · about 0 hours at 4 vCPU",
            "lapsedAt":"2027-01-31T12:00:00.000Z","ended":{"plan":"Plus","at":"2027-01-01T12:00:00.000Z"}
        """)
        assertEquals(
            listOf("Plorigo's saved Cloud tasks, bots on Cloud and project setups were deleted on 31 Jan, after 30 days with no plan or credit."),
            CloudText.planInfo(gone, at("2027-02-02T12:00:00.000Z")),
        )
        assertFalse(CloudText.noPlan(gone))
        val none = summary(""""plan":{"id":"free","name":"Free"},"creditCents":0,"leftCents":0,"trial":{"open":true,"on":false}""")
        assertTrue(CloudText.noPlan(none))
        assertEquals("Side Projects has no Cloud plan.", CloudText.noPlanLine("Side Projects"))
        val credit = summary("""
            "plan":{"id":"plus","name":"Plus"},"includedCents":2000,"includedUsedCents":2000,"creditCents":2500,"leftCents":2500,
            "warning":{"kind":"credit","text":"Plus's $20 is used up. Cloud is now spending Plorigo's credit: $25.00 left."}
        """)
        assertNull(CloudText.strip(credit))
        assertEquals("a phone names no plan's price", emptyList<String>(), CloudText.planInfo(credit))
    }

    @Test fun usageBarsHoursAndSpenders() {
        val days = listOf(320, 490, 230, 340) + List(27) { 0 }
        val spenders = (0 until 14).joinToString(",") { i ->
            """{"key":"m$i","kind":"task","title":"Task $i","by":"Ismat","size":"4cpu-8gb","seconds":3600,"cents":10}"""
        }
        val s = summary("""
            "plan":{"id":"plus","name":"Plus"},"usage":{"from":"2026-12-01T00:00:00.000Z","to":"2027-01-01T00:00:00.000Z",
            "days":$days,"totalCents":1380,
            "sizes":[{"size":"4cpu-8gb","seconds":345600,"cents":960},{"size":"8cpu-16gb","seconds":75600,"cents":420}],
            "spenders":[$spenders]}
        """)
        val u = s.usage
        assertNotNull(u)
        u!!
        val now = at("2026-12-04T15:00:00.000Z")
        assertEquals("December: $13.80", CloudText.usageTitle(u))
        assertEquals("1 Dec" to "31 Dec", CloudText.usageEnds(u, now))
        val bars = CloudText.usageBars(u, now)
        assertEquals(31, bars.size)
        assertEquals(
            listOf(CloudText.BarState.Spent, CloudText.BarState.Spent, CloudText.BarState.Spent, CloudText.BarState.Today, CloudText.BarState.None),
            bars.take(5).map { it.state },
        )
        assertEquals(1.0, bars[1].share, 0.0)
        assertEquals("1 Dec $3.20, 2 Dec $4.90, 3 Dec $2.30, 4 Dec $3.40 so far", CloudText.barsLabel(u, now))
        assertEquals(listOf("96 h", "21 h"), u.sizes.map { CloudText.hours(it.seconds) })
        assertEquals("40 min", CloudText.hours(2400.0))
        assertEquals("14 h (8 vCPU)", CloudText.hours(50400.0, "8cpu-16gb"))
        assertEquals("December: $13.80 across 14 tasks", CloudText.spendersLine(u))
        val bot = CloudBilling.Spender(key = "b", kind = "bot", title = null, by = "Wain ADE: Senior Engineer", size = "4cpu-8gb", seconds = 50400.0, cents = 280.0)
        assertEquals(listOf("A bot", "Wain ADE: Senior Engineer · 14 h"), listOf(CloudText.spenderTitle(bot), CloudText.spenderLine(bot)))
        // A month that isn't a calendar one.
        val odd = CloudBilling.Usage(from = "2026-12-15T00:00:00.000Z", to = "2027-01-15T00:00:00.000Z")
        assertEquals("This month: $0.00", CloudText.usageTitle(odd))
    }

    @Test fun pausedLineMenuMarkAndPrice() {
        val paused = wireJson.decodeFromString<CloudMachine>("""{"id":"m1","phase":"paused","pausedFor":"no_credit","org":{"id":"o1","name":"Plorigo"}}""")
        assertEquals("Paused: Plorigo is out of Cloud time.", CloudText.paused(paused))
        val idle = wireJson.decodeFromString<CloudMachine>("""{"id":"m1","phase":"paused","pausedFor":"idle","org":{"id":"o1","name":"Plorigo"}}""")
        assertNull(CloudText.paused(idle))

        val state = wireJson.decodeFromString<CloudState>("""
            {"signedIn":true,"orgs":[{"id":"c1","name":"Chatale AI","plan":{"name":"Free"},"trial":{"on":true},"leftCents":90,"low":true}]}
        """)
        val row = CloudText.row(state, null)!!
        assertEquals("Chatale AI", row.line)
        assertTrue(row.low)

        assertEquals(listOf("$5", "$12.50"), listOf(CloudText.price(500.0), CloudText.price(1250.0)))
    }
}
