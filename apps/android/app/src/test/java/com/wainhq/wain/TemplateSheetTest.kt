package com.wainhq.wain

import com.wainhq.wain.ui.botTemplates
import com.wainhq.wain.ui.templateMachine
import com.wainhq.wain.wire.Bot
import com.wainhq.wain.wire.Welcome
import com.wainhq.wain.wire.decodeList
import com.wainhq.wain.wire.wireJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** #202: where New bot's sheet makes a template bot, and the wire it reads. */
class TemplateSheetTest {
    private val bots = decodeList<Bot>(wireJson.parseToJsonElement("""[
        {"id":"w","name":"Wain Bot","path":"/w","welcome":"wain","created":"2026-12-04T10:00:00+00:00"},
        {"id":"a","name":"Ops","path":"/a","created":"2026-11-01T09:00:00+00:00"},
        {"id":"d","name":"Designer","path":"/d","template":"designer","created":"2026-12-03T09:00:00+04:00"}
    ]"""))

    @Test
    fun theNewestBotsMachineWhileItIsUp() {
        val on = listOf("mac" to bots[0], "mac" to bots[1], "box" to bots[2])
        // Wain Bot is newer, but every Mac makes its own.
        assertEquals("box", templateMachine(on, listOf("mac", "box")))
        assertEquals("mac", templateMachine(on, listOf("mac")))
        assertEquals("mac", templateMachine(emptyList(), listOf("mac", "box")))
        assertNull(templateMachine(on, emptyList()))
        assertEquals("designer", bots[2].template)
    }

    @Test
    fun aServerSaysItMakesTemplates() {
        assertEquals(1, wireJson.decodeFromString<Welcome>("""{"v":1,"botTemplates":1}""").botTemplates)
        assertNull(wireJson.decodeFromString<Welcome>("""{"v":1}""").botTemplates)
        assertEquals(listOf("designer", "senior-software-engineer", "product-manager"), botTemplates.map { it.id })
    }
}
