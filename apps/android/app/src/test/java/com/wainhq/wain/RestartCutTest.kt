package com.wainhq.wain

import com.wainhq.wain.model.Item
import com.wainhq.wain.model.buildTurns
import com.wainhq.wain.wire.AgentEvent
import com.wainhq.wain.wire.Payload
import com.wainhq.wain.wire.RestartCut
import com.wainhq.wain.wire.parseDate
import com.wainhq.wain.wire.wireJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** A server restart's line (#165): where it lands in the turns, and what it says. */
class RestartCutTest {
    private fun event(id: String, payload: String): AgentEvent =
        AgentEvent.decode(wireJson.parseToJsonElement("""{"id":"$id","sessionId":"s","payload":$payload}"""))!!

    private fun cut(outcome: String, cause: String = "restart", subagents: Int = 0, at: String? = null) =
        RestartCut(outcome, cause, subagents, at)

    @Test fun lineSitsUnderTheCutTurnOutOfItsFold() {
        val turns = buildTurns(listOf(
            event("p", """{"type":"user_message","text":"push it"}"""),
            event("t", """{"type":"tool_call_started","callId":"a","name":"Bash","toolType":"shell","input":{"command":"git push"}}"""),
            event("r", """{"type":"restart_cut","outcome":"resumed","cause":"restart","subagents":["x"]}"""),
            event("k", """{"type":"user_message","text":"[Wain: …]","kickoff":true}"""),
            event("d", """{"type":"assistant_text","text":"Checking whether it landed."}"""),
        ), busy = false)
        assertEquals(2, turns.size)
        val line = turns[0].segments.single().cards.single()
        assertEquals(cut("resumed", subagents = 1), line.restart)
        assertEquals("the line counted as a row a fold hides", 1, turns[0].rows)
        assertNull(turns[1].prompt)
    }

    @Test fun decodesAndSaysWhatHappened() {
        val p = event("r", """{"type":"restart_cut","outcome":"stopped","cause":"quit","subagents":[]}""").payload
        assertEquals("Stopped when Wain quit completely.", (p as Payload.RestartCutLine).cut.line())
        assertEquals("Resumed after an update", cut("resumed", "update").line())
        assertEquals("Resumed after a restart · 2 subagents were stopped", cut("resumed", subagents = 2).line())
        assertEquals("Cut off by a restart again. Not resumed, to avoid a loop.", cut("cut_again").line())
        assertEquals("Stopped by `wain server stop`.", cut("stopped", "server_stop").line())
        val now = parseDate("2026-12-05T14:00:00Z")!!
        assertEquals("Not resumed: a restart cut this off 3 days ago.", cut("too_old", at = "2026-12-02T13:00:00Z").line(now))
        assertEquals("Not resumed: a restart cut this off over a day ago.", cut("too_old").line(now))
        assertNull(cut("later").line())
    }
}
