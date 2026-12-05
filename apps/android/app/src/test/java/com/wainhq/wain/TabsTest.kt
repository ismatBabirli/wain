package com.wainhq.wain

import com.wainhq.wain.model.BotRank
import com.wainhq.wain.model.HomeEntry
import com.wainhq.wain.model.HomeKind
import com.wainhq.wain.model.HomeSection
import com.wainhq.wain.model.MachineDot
import com.wainhq.wain.model.RoutinePlaces
import com.wainhq.wain.model.botOrder
import com.wainhq.wain.model.chipSpoken
import com.wainhq.wain.model.homeSections
import com.wainhq.wain.model.machineDot
import com.wainhq.wain.model.nextRunLabel
import com.wainhq.wain.model.routineOrder
import com.wainhq.wain.model.scheduleLabel
import com.wainhq.wain.model.tailnetOnly
import com.wainhq.wain.model.usageChips
import com.wainhq.wain.model.windowLabel
import com.wainhq.wain.model.headline
import com.wainhq.wain.model.used
import com.wainhq.wain.wire.Routine
import com.wainhq.wain.wire.RoutineSchedule
import com.wainhq.wain.wire.decodeList
import com.wainhq.wain.wire.UsageReading
import com.wainhq.wain.wire.UsageWindow
import com.wainhq.wain.wire.parseDate
import com.wainhq.wain.wire.wireJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TabsTest {
    private fun e(session: String, k: HomeKind, at: Long) = HomeEntry(session, k, at, "$session/$k")

    @Test fun homeFilesEachSessionOnceAtItsMostUrgentPlace() {
        val out = homeSections(listOf(
            e("a", HomeKind.Working, 5), e("a", HomeKind.Card, 1),
            e("b", HomeKind.Fresh, 9), e("b", HomeKind.Working, 2),
            e("c", HomeKind.Fresh, 3),
            // A card outranks a ready PR, and a ready PR a stall, on one session.
            e("d", HomeKind.Merge, 8), e("d", HomeKind.Card, 4), e("e", HomeKind.Stall, 7), e("e", HomeKind.Merge, 6),
        ))
        assertEquals(listOf("e/Merge", "d/Card", "a/Card"), out[HomeSection.Waiting]!!.map { it.value })
        assertEquals(listOf("b"), out[HomeSection.Working]!!.map { it.session })
        assertEquals(listOf("c"), out[HomeSection.Fresh]!!.map { it.session })
    }

    @Test fun waitingCountsRowsNewestFirst() {
        val out = homeSections(listOf(e("a", HomeKind.Card, 1), e("b", HomeKind.Stall, 7), e("c", HomeKind.Merge, 4)))
        assertEquals(listOf(7L, 4L, 1L), out[HomeSection.Waiting]!!.map { it.at })
        assertNull(out[HomeSection.Working])
        assertTrue(homeSections(emptyList<HomeEntry<String>>()).isEmpty())
    }

    @Test fun botsSortWaitingUnreadWorkingThenRecent() {
        val ranks = mapOf(
            "idle-new" to BotRank(false, false, false, 90), "working" to BotRank(false, false, true, 10),
            "unread" to BotRank(false, true, false, 5), "waiting" to BotRank(true, true, true, 1),
            "idle-old" to BotRank(false, false, false, 2),
        )
        assertEquals(listOf("waiting", "unread", "working", "idle-new", "idle-old"), botOrder(ranks.keys.toList()) { ranks[it]!! })
    }

    @Test fun theReadersOrderBeatsRecencyWithinATier() {
        val ranks = mapOf(
            "idle-new" to BotRank(false, false, false, 90), "second" to BotRank(false, false, false, 5, order = 1),
            "first" to BotRank(false, false, false, 2, order = 0), "waiting" to BotRank(true, false, false, 1, order = 2),
            "idle-old" to BotRank(false, false, false, 3),
        )
        assertEquals(listOf("waiting", "first", "second", "idle-new", "idle-old"), botOrder(ranks.keys.toList()) { ranks[it]!! })
    }

    @Test fun machineDotIsTheWorst() {
        assertNull(machineDot(emptyList()))
        assertEquals(MachineDot.Fine, machineDot(listOf(MachineDot.Fine, MachineDot.Fine)))
        assertEquals(MachineDot.Unreachable, machineDot(listOf(MachineDot.Fine, MachineDot.Unreachable)))
        assertEquals(MachineDot.NeedsYou, machineDot(listOf(MachineDot.Unreachable, MachineDot.NeedsYou, MachineDot.Fine)))
    }

    private fun r(name: String, every: Int? = null, at: String? = null, days: List<Int> = emptyList(), paused: Boolean = false, next: String? = null) =
        Routine("id-$name", name = name, schedule = RoutineSchedule(every, at, days), paused = paused, nextRun = next)

    @Test fun schedulesReadAsTheServerSaysThem() {
        assertEquals("Every 2h", scheduleLabel(r("x", every = 120)))
        assertEquals("Every 1d", scheduleLabel(r("x", every = 1440)))
        assertEquals("Every 45m", scheduleLabel(r("x", every = 45)))
        assertEquals("Daily at 18:00", scheduleLabel(r("x", at = "18:00")))
        assertEquals("Weekdays at 09:00", scheduleLabel(r("x", at = "09:00", days = listOf(4, 3, 2, 1, 0))))
        assertEquals("Weekends at 10:00", scheduleLabel(r("x", at = "10:00", days = listOf(5, 6))))
        assertEquals("Mon, Fri at 16:00", scheduleLabel(r("x", at = "16:00", days = listOf(4, 0))))
    }

    @Test fun nextRunWords() {
        val now = parseDate("2026-11-13T12:00:00Z")!!
        val t = { _: Long -> "T" }
        val d = { _: Long -> "D" }
        assertEquals("Paused", nextRunLabel(r("x", paused = true), now, t, d))
        assertEquals("Not scheduled", nextRunLabel(r("x"), now, t, d))
        assertEquals("Due now", nextRunLabel(r("x", next = "2026-11-13T11:59:00Z"), now, t, d))
        assertEquals("Next in 34m", nextRunLabel(r("x", next = "2026-11-13T12:34:00Z"), now, t, d))
        assertTrue(nextRunLabel(r("x", next = "2026-11-20T12:34:00Z"), now, t, d).endsWith("on D"))
    }

    /** `list_routines` as the server writes it: the instructions the details edit, and a bad entry costing itself alone. */
    @Test fun routinesReadTheirInstructions() {
        val list = decodeList<Routine>(wireJson.parseToJsonElement(
            """[{"id":"r1","botId":"b","name":"PR watch","prompt":"Check #970's CI.\nSay when it is green.","schedule":{"everyMinutes":30,"days":[]},
                "check":"gh pr checks 970","paused":false,"created":"x","nextRun":"2026-11-13T12:30:00Z","lastResult":{"outcome":"silent","at":"y"}},
               {"name":"no id"},
               {"id":"r2","schedule":{"at":"09:00"}}]""",
        ))
        assertEquals(listOf("r1", "r2"), list.map { it.id })
        assertEquals("Check #970's CI.\nSay when it is green.", list[0].prompt)
        assertEquals("", list[1].prompt)
    }

    @Test fun routinesSoonestFirstPausedLast() {
        val list = listOf(
            r("paused", paused = true), r("later", next = "2026-11-13T18:00:00Z"),
            r("soon", next = "2026-11-13T12:30:00Z"), r("unscheduled"),
        )
        assertEquals(listOf("soon", "later", "unscheduled", "paused"), routineOrder(list) { it }.map { it.name })
    }

    @Test fun aRoutineKeepsThePlaceItWasFirstReadIn() {
        val places = RoutinePlaces()
        places.read("mac", listOf(r("paused", paused = true), r("later", next = "2026-11-13T18:00:00Z"), r("soon", next = "2026-11-13T12:30:00Z")))
        // soon paused and paused resumed, both staying put; later ran, its next run now past new's.
        val now = listOf(
            "mac" to r("paused"), "mac" to r("later", next = "2026-11-14T18:00:00Z"), "mac" to r("soon", paused = true),
            "mac" to r("new", next = "2026-11-13T20:00:00Z"), "mac" to r("quiet", paused = true),
        )
        places.read("mac", now.map { it.second })
        val order = { list: List<Pair<String, Routine>> -> places.order(list, { it.first }) { it.second }.map { "${it.first} ${it.second.name}" } }
        assertEquals(listOf("mac soon", "mac later", "mac new", "mac paused", "mac quiet"), order(now))
        // The same id on another machine is its own routine, placed by its own first read.
        val box = "box" to r("soon", next = "2026-11-13T12:10:00Z")
        places.read("box", listOf(box.second))
        assertEquals("box soon", order(now + box).first())
    }

    private fun reading(h: String, five: Double?, limited: Boolean = false, weekly: Double? = null) = UsageReading(
        h, limited = limited, at = "2026-11-26T12:00:00Z",
        windows = listOfNotNull(
            five?.let { UsageWindow("five_hour", it, "2026-11-26T14:00:00Z", 300) },
            weekly?.let { UsageWindow("weekly", it, "2026-12-01T09:00:00Z", 10080) },
        ),
    )

    @Test fun chipsTakeEachAgentsWorstMachineLimitedFirst() {
        val chips = usageChips(listOf(
            reading("codex", 49.0), reading("claude_code", 30.0), reading("claude_code", 84.0),
            reading("pi", null), reading("grok", 10.0, limited = true),
        ))
        assertEquals(listOf("grok", "claude_code", "codex"), chips.map { it.harness })
        assertEquals(84.0, chips[1].percent, 0.0)
        assertTrue(chips[0].limited)
    }

    @Test fun aSpentWeeklyHoldsTheChipUntilItResets() {
        val chip = usageChips(listOf(reading("claude_code", 40.0, weekly = 100.0))).single()
        assertTrue(chip.limited)
        assertEquals("2026-12-01T09:00:00Z", chip.back)
    }

    @Test fun aReadingWithNoFiveHourIsReadByItsFullestWindow() {
        val weeklyOnly = UsageReading("claude_code", at = "x", windows = listOf(
            UsageWindow("other", 20.0, "2026-12-20T00:00:00Z", 43200), UsageWindow("weekly", 74.0, "2026-12-01T09:00:00Z", 10080),
        ))
        assertEquals("weekly", weeklyOnly.headline?.kind)
        assertEquals(74.0, usageChips(listOf(weeklyOnly)).single().percent, 0.0)
    }

    @Test fun aChipSaysWhichWindowItReads() {
        val weekly = usageChips(listOf(UsageReading("claude_code", at = "x", windows = listOf(UsageWindow("weekly", 77.0, null, 10080))))).single()
        assertEquals("Weekly", weekly.window)
        assertEquals("Claude, 77% of the weekly window", chipSpoken(weekly, null))
        val five = usageChips(listOf(reading("codex", 49.0))).single()
        assertEquals("Codex, 49% of the 5-hour window", chipSpoken(five, null))
        assertEquals("Codex, back 15:30", chipSpoken(five, "back 15:30"))
    }

    @Test fun aWindowWithNoFigureIsSpentOnlyOnALimitedReading() {
        val rejected = UsageReading("claude_code", limited = true, at = "x", windows = listOf(UsageWindow("five_hour", null, "2026-11-26T14:00:00Z")))
        assertEquals(100.0, rejected.used(rejected.windows[0]))
        val chip = usageChips(listOf(rejected)).single()
        assertTrue(chip.limited)
        assertEquals(100.0, chip.percent, 0.0)
        assertEquals("2026-11-26T14:00:00Z", chip.back)
        // Not limited: no figure, never the headline, and no chip from it alone.
        val blank = UsageReading("codex", at = "x", windows = listOf(UsageWindow("five_hour", null), UsageWindow("weekly", 8.0)))
        assertNull(blank.used(blank.windows[0]))
        assertEquals("weekly", blank.headline?.kind)
        assertTrue(usageChips(listOf(UsageReading("pi", at = "x", windows = listOf(UsageWindow("five_hour", null))))).isEmpty())
    }

    @Test fun windowNames() {
        assertEquals("5-hour", windowLabel(UsageWindow("five_hour")))
        assertEquals("Weekly", windowLabel(UsageWindow("weekly")))
        assertEquals("30-day", windowLabel(UsageWindow("other", minutes = 43200)))
    }

    @Test fun readingsDecodeLeniently() {
        val list = UsageReading.list(wireJson.parseToJsonElement("""
            [{"harness":"claude_code","limited":null,"at":"2026-11-26T12:04:00Z","windows":[{"kind":"five_hour","usedPercent":84.0,"resetsAt":"2026-11-26T14:00:00Z","minutes":300},{"kind":"mystery"}]},
             {"plan":"plus"},
             {"harness":"codex","plan":"plus","windows":[]}]
        """))
        assertEquals(listOf("claude_code", "codex"), list.map { it.harness })
        assertEquals(2, list[0].windows.size)
        assertEquals("plus", list[1].plan)
    }

    @Test fun aTailnetAddressIsKnownByItsHostAlone() {
        assertTrue(tailnetOnly("wss://box.tail1a2b.ts.net"))
        assertTrue(tailnetOnly("https://Box.tail1a2b.TS.NET:443/"))
        assertEquals(false, tailnetOnly("wss://a.relay.wainhq.com"))
        assertEquals(false, tailnetOnly("wss://ts.net.example.com"))
    }
}
