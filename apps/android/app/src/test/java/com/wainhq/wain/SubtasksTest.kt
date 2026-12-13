package com.wainhq.wain

import com.wainhq.wain.model.ownPr
import com.wainhq.wain.model.ownPrUnder
import com.wainhq.wain.wire.PrMark
import com.wainhq.wain.wire.SessionItem
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SubtasksTest {

    private fun pr(n: Int) = PrMark(n, "b$n", state = "OPEN", url = "https://github.com/o/r/pull/$n")

    @Test
    fun aSubtaskOnItsParentsBranchHasNoPrOfItsOwn() {
        assertNull(ownPr(pr(1), pr(1)))
        assertEquals(2, ownPr(pr(2), pr(1))?.number)
        assertEquals(2, ownPr(pr(2), null)?.number)
        assertNull(ownPr(null, pr(1)))
    }

    @Test
    fun aSubtaskOfASettledTaskSharesThePrOfTheTaskThatAdoptedIt() {
        // A → B → C with B settled: C hangs under A, so A's PR is the one it shares.
        val a = SessionItem("a", parentSessionId = "bot")
        val b = SessionItem("b", parentSessionId = "a", archived = true)
        val c = SessionItem("c", parentSessionId = "b", adoptedBy = "a")
        val held = listOf(a, b, c).associateBy { it.sessionId }
        val prs = mapOf("a" to pr(1), "b" to pr(1))
        assertNull(ownPrUnder(c, pr(1), held::get) { prs[it.sessionId] })
        assertEquals(2, ownPrUnder(c, pr(2), held::get) { prs[it.sessionId] }?.number)
        // B live again: C hangs under B.
        val live = held + ("b" to b.copy(archived = null))
        assertNull(ownPrUnder(c, pr(1), live::get) { prs[it.sessionId] })
        assertEquals(1, ownPrUnder(c, pr(1), live::get) { if (it.sessionId == "b") pr(3) else prs[it.sessionId] }?.number)
    }
}
