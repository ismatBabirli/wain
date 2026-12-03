package com.wainhq.wain

import com.wainhq.wain.model.opensTurn
import com.wainhq.wain.model.toTurnStart
import com.wainhq.wain.wire.AgentEvent
import com.wainhq.wain.wire.Snapshot
import com.wainhq.wain.wire.WainError
import com.wainhq.wain.wire.wireJson
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * #204: a server bounds each transcript read by bytes, so a turn larger than one read arrives in
 * several. The transcript lands it whole, read on up to its prompt, in order and nothing twice.
 */
class TurnStartTest {
    private fun event(i: Int, prompt: Boolean): AgentEvent {
        val payload = if (prompt) """{"type":"user_message","text":"go"}""" else """{"type":"assistant_text","text":"step"}"""
        return AgentEvent.decode(wireJson.parseToJsonElement("""{"id":"e$i","sessionId":"s","subagent":null,"payload":$payload}"""))!!
    }

    private val log = (0 until 12).map { event(it, prompt = it == 0 || it == 2) }

    /**
     * Event `i` sits at byte `i`. A one-turn page ending at [before] opens on the turn's prompt, or
     * holds the [size] events above it where the turn is longer, as the server's byte budget does.
     */
    private fun page(before: Int, size: Int): Snapshot {
        var from = maxOf(0, before - size)
        (before - 1 downTo from).firstOrNull { log[it].opensTurn }?.let { from = it }
        return Snapshot(log.subList(from, before), if (from > 0) from else null)
    }

    @Test fun readsOnUpATurnSplitBetweenReads() = runTest {
        val reads = mutableListOf<Int>()
        val whole = toTurnStart(page(log.size, 3)) { reads += it; page(it, 3) }
        assertEquals(log.drop(2).map { it.id }, whole.events.map { it.id })
        assertEquals(2, whole.olderBefore)
        assertEquals(listOf(9, 6, 3), reads)
    }

    @Test fun leavesAPageOpeningOnATurnAlone() = runTest {
        val read = Snapshot(log.drop(2), 2)
        assertEquals(read, toTurnStart(read) { throw WainError("read") })
    }

    @Test fun stopsAtTheTopAndOnAReadThatMovesNothing() = runTest {
        val top = toTurnStart(Snapshot(listOf(log[1]), 1)) { page(it, 5) }
        assertEquals(listOf("e0", "e1"), top.events.map { it.id })
        assertNull(top.olderBefore)
        val stuck = toTurnStart(Snapshot(log.drop(4), 4)) { Snapshot(emptyList(), 4) }
        assertEquals(log.size - 4, stuck.events.size)
    }
}
