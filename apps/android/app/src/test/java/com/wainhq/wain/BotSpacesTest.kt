package com.wainhq.wain

import com.wainhq.wain.wire.Bot
import com.wainhq.wain.wire.Welcome
import com.wainhq.wain.wire.wireJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class BotSpacesTest {
    @Test fun scopesByExactSpaceAndIgnoresLegacyGroup() {
        val legacy = wireJson.decodeFromString<Bot>("""{"id":"a","name":"Work: QA","path":"/a","group":"Work","order":2}""")
        val assigned = Bot(id = "b", name = "Engineer", path = "/b", space = "Work", order = 1)
        val all = listOf(assigned, legacy)
        assertNull(legacy.space)
        assertEquals(listOf("a"), all.filter { it.isInSpace("work") }.map { it.id })
        assertEquals(listOf("b", "a"), all.filter { it.isInSpace(null) }.map { it.id })
        assertEquals(listOf("b", "a"), all.filter { it.isInSpace("Work") }.map { it.id })
        assertNull(wireJson.decodeFromString<Welcome>("""{"botGroups":1}""").botSpaces)
    }
}
