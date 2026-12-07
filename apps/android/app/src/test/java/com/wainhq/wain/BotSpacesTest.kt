package com.wainhq.wain

import com.wainhq.wain.wire.Bot
import com.wainhq.wain.wire.Welcome
import com.wainhq.wain.wire.wireJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class BotSpacesTest {
    @Test fun scopesByExactSpaceAndIgnoresLegacyGroup() {
        val legacy = wireJson.decodeFromString<Bot>("""{"id":"a","name":"Work: QA","path":"/a","group":"Work","order":2}""")
        val assigned = Bot(id = "b", name = "Engineer", path = "/b", space = "Work", order = 1)
        val other = Bot(id = "c", name = "Research", path = "/c", space = "Studio", order = 3)
        val all = listOf(assigned, legacy, other)
        assertNull(legacy.space)
        assertTrue(all.none { it.isInSpace("work") })
        assertEquals(listOf("b", "a", "c"), all.filter { it.isInSpace(null) }.map { it.id })
        assertEquals(listOf("b"), all.filter { it.isInSpace("Work") }.map { it.id })
        assertEquals(listOf("c"), all.filter { it.isInSpace("Studio") }.map { it.id })
        val cleared = listOf(assigned.copy(space = null), legacy, other)
        assertTrue(cleared.none { it.isInSpace("Work") })
        assertEquals(all.map { it.id }, cleared.filter { it.isInSpace(null) }.map { it.id })
        assertNull(wireJson.decodeFromString<Welcome>("""{"botGroups":1}""").botSpaces)
    }
}
