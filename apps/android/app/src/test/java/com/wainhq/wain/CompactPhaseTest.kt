package com.wainhq.wain

import com.wainhq.wain.store.CompactPhase
import com.wainhq.wain.store.CompactSend
import com.wainhq.wain.wire.Payload
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class CompactPhaseTest {

    private fun kickoff(text: String = "/compact") =
        Payload.UserMessage(text, null, null, false, emptyList(), true, null)

    private fun own() = Payload.UserMessage("hello", null, null, false, emptyList(), false, null)

    private fun boundary() = Payload.ContextCompacted(152_000, 16_000, "before_sending")

    @Test
    fun walksCompactingSendingAccepted() {
        val (started, announced) = CompactSend.step(CompactSend(), kickoff(), 1_000)
        assertEquals(CompactPhase.Compacting, started?.phase)
        assertEquals(CompactPhase.Compacting, announced)
        val (sent, announcedSent) = CompactSend.step(started!!, boundary(), 3_000)
        assertEquals(CompactPhase.Sending, sent?.phase)
        assertEquals(CompactPhase.Sending, announcedSent)
        val (done, _) = CompactSend.step(sent!!, own(), 4_000)
        assertNull(done)
    }

    @Test
    fun endedCompactTurnIsTheFallback() {
        val started = CompactSend.step(CompactSend(), kickoff(), 0).first!!
        val (failed, announced) = CompactSend.step(started, Payload.TurnCompleted(false, null), 5_000)
        assertEquals(CompactPhase.Failed, failed?.phase)
        assertEquals(CompactPhase.Failed, announced)
        val (done, again) = CompactSend.step(failed!!, own(), 6_000)
        assertNull(done)
        assertNull(again)
    }

    @Test
    fun failedCompactionIsTheFallbackAtOnce() {
        val started = CompactSend.step(CompactSend(), kickoff(), 0).first!!
        val failedBoundary = Payload.ContextCompacted(null, null, "before_sending", error = "Auto-compaction failed: too long")
        val (failed, announced) = CompactSend.step(started, failedBoundary, 3_000)
        assertEquals(CompactPhase.Failed, failed?.phase)
        assertEquals(CompactPhase.Failed, announced)
        val (done, _) = CompactSend.step(failed!!, own(), 6_000)
        assertNull(done)
    }

    @Test
    fun piInstantCloseIsNotAFailure() {
        val started = CompactSend.step(CompactSend(), kickoff(), 1_000).first!!
        val (next, _) = CompactSend.step(started, Payload.TurnCompleted(false, null), 1_050)
        assertEquals(CompactPhase.Compacting, next?.phase)
    }

    @Test
    fun acceptanceWhileCompactingAnnouncesTheFallbackOnce() {
        val (done, announced) = CompactSend.step(CompactSend(CompactPhase.Compacting, 0), own(), 9_000)
        assertNull(done)
        assertEquals(CompactPhase.Failed, announced)
    }
}
