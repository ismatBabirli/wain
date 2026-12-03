package com.wainhq.wain

import com.wainhq.wain.model.RollUp
import com.wainhq.wain.model.botSections
import com.wainhq.wain.model.groupKey
import com.wainhq.wain.model.groupNameProblem
import com.wainhq.wain.model.shortName
import com.wainhq.wain.model.shortNames
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

// The desktop's cases from `src/lib/bots.test.ts`, so all three apps file bots alike.
class BotGroupsTest {
    private data class B(val id: String, val group: String? = null)

    private fun drawn(list: List<B>) = botSections(list) { it.group }.map { s -> s.name to s.items.map { it.id } }

    @Test fun drawsTheUngroupedBotsFirstThenEachGroupWhereItsFirstBotSits() {
        val list = listOf(B("w1", "Wain"), B("u1"), B("c1", "Chatale AI"), B("w2", " wain "), B("u2"))
        assertEquals(listOf(null to listOf("u1", "u2"), "Wain" to listOf("w1", "w2"), "Chatale AI" to listOf("c1")), drawn(list))
        assertEquals(listOf(null, "wain", "chatale ai"), botSections(list) { it.group }.map { it.key })
    }

    @Test fun leavesOutAnEmptyUngroupedRunAndReadsABlankGroupAsNone() {
        assertEquals(listOf("ops"), botSections(listOf(B("a", "Ops"))) { it.group }.map { it.key })
        assertNull(groupKey("  "))
        assertNull(groupKey(null))
        assertEquals(listOf(null to listOf("a")), drawn(listOf(B("a", " "))))
    }

    @Test fun refusesABlankNameAndAnotherGroupsInAnyCase() {
        val groups = listOf("Wain", "Chatale AI")
        assertEquals("A group needs a name.", groupNameProblem("  ", groups))
        assertEquals("A group with that name already exists.", groupNameProblem("chatale ai ", groups))
        assertNull(groupNameProblem("Jango AI", groups))
    }

    @Test fun letsARenameKeepItsOwnNameInAnotherCase() {
        val groups = listOf("Wain", "Chatale AI")
        assertNull(groupNameProblem("WAIN", groups, "wain"))
        assertEquals("A group with that name already exists.", groupNameProblem("Wain", groups, "chatale ai"))
    }

    @Test fun takesTheGroupsNameAndASeparatorOffTheFront() {
        assertEquals("Senior Engineer", shortName("Wain: Senior Engineer", "Wain"))
        assertEquals("Manager", shortName("Wain Manager", "Wain"))
        assertEquals("Engineer", shortName("chatale ai - Engineer", "Chatale AI"))
        assertEquals("QA", shortName("Jango·QA", "Jango"))
    }

    @Test fun keepsTheWholeNameWhereTheGroupIsNotAWordAtItsStartOrNothingIsLeft() {
        assertEquals("Wainwright", shortName("Wainwright", "Wain"))
        assertEquals("Research", shortName("Research", "Wain"))
        assertEquals("Wain", shortName("Wain", "Wain"))
        assertEquals("Wain: ", shortName("Wain: ", "Wain"))
    }

    @Test fun keepsTheWholeNamesOfTwoThatWouldReadAlike() {
        assertEquals(listOf("Wain: QA", "QA", "Manager"), shortNames(listOf("Wain: QA", "QA", "Wain Manager"), "Wain"))
        assertEquals(listOf("Designer", "Engineer"), shortNames(listOf("Wain: Designer", "Wain: Engineer"), "Wain"))
        // The Scroll through groups board: both of Infra's engineers keep their names.
        assertEquals(listOf("Infra: Engineer", "Engineer", "Ops"), shortNames(listOf("Infra: Engineer", "Engineer", "Ops"), "Infra"))
    }

    @Test fun rollUpSaysEachMarkOnItsOwnAndBoth() {
        assertEquals("needs you", RollUp(asking = true, unread = false).spoken)
        assertEquals("unread", RollUp(asking = false, unread = true).spoken)
        assertEquals("needs you, unread", RollUp(asking = true, unread = true).spoken)
        assertEquals("", RollUp(asking = false, unread = false).spoken)
    }
}
