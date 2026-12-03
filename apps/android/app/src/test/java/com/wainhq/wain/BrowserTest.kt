package com.wainhq.wain

import com.wainhq.wain.wire.BrowserInput
import com.wainhq.wain.wire.BrowserSetup
import com.wainhq.wain.wire.FrameMeta
import com.wainhq.wain.wire.ServerBrowserList
import com.wainhq.wain.wire.bareUrl
import com.wainhq.wain.wire.googleRefusedLine
import com.wainhq.wain.wire.pagePoint
import com.wainhq.wain.wire.parseBrowserFrame
import com.wainhq.wain.wire.wireJson
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The server browser's wire on the phone (#168): frames in, input out, setup read. */
class BrowserTest {
    private fun frame(header: String, jpeg: ByteArray): ByteArray {
        val h = header.toByteArray()
        val n = h.size
        return byteArrayOf(0xFE.toByte(), (n ushr 24).toByte(), (n ushr 16).toByte(), (n ushr 8).toByte(), n.toByte()) + h + jpeg
    }

    @Test
    fun parsesAFrameHeaderAndFindsItsJpeg() {
        val bytes = frame("""{"sessionId":"s1","tab":3,"seq":7,"metadata":{"deviceWidth":412,"deviceHeight":700,"pageScaleFactor":1,"scrollOffsetX":0}}""",
            byteArrayOf(0xFF.toByte(), 0xD8.toByte()))
        val (header, start) = parseBrowserFrame(bytes)!!
        assertEquals("s1", header.sessionId)
        assertEquals(3, header.tab)
        assertEquals(7L, header.seq)
        assertEquals(412.0, header.metadata.deviceWidth, 0.0)
        assertEquals(listOf(0xFF.toByte(), 0xD8.toByte()), bytes.drop(start))
    }

    @Test
    fun refusesWhatIsNotAFrame() {
        assertNull(parseBrowserFrame(byteArrayOf(0x7B, 0, 0, 0, 1)))
        assertNull(parseBrowserFrame(byteArrayOf(0xFE.toByte(), 0, 0)))
        assertNull(parseBrowserFrame(byteArrayOf(0xFE.toByte(), 0, 0, 0, 50, 0x7B)))
    }

    @Test
    fun oneLetterIsAKeyCarryingItsText() {
        assertEquals(listOf(
            BrowserInput.Key("down", "a", "KeyA", 65, "a"),
            BrowserInput.Key("up", "a", "KeyA", 65, null),
        ), BrowserInput.typed("a"))
        assertEquals(BrowserInput.Key("down", "7", "Digit7", 55, "7"), BrowserInput.typed("7").first())
        assertEquals(BrowserInput.Key("down", " ", "Space", 32, " "), BrowserInput.typed(" ").first())
        assertEquals(BrowserInput.Key("down", "@", "", 0, "@"), BrowserInput.typed("@").first())
    }

    @Test
    fun returnSubmitsAndLongerTextIsInserted() {
        assertEquals(BrowserInput.Key("down", "Enter", "Enter", 13, "\r"), BrowserInput.typed("\n").first())
        assertEquals(listOf(BrowserInput.Text("hunter2")), BrowserInput.typed("hunter2"))
        assertEquals(listOf(BrowserInput.Text("é")), BrowserInput.typed("é"))
        assertEquals(listOf(BrowserInput.Text("👍")), BrowserInput.typed("👍"))
    }

    @Test
    fun inputEncodesAsTheServerReadsIt() {
        val tap = BrowserInput.tap(10.0, 20.0).map { it.json }
        assertEquals(JsonPrimitive("mouse"), tap[0]["type"])
        assertEquals(JsonPrimitive("left"), tap[0]["button"])
        assertEquals(JsonPrimitive(1), tap[0]["clickCount"])
        assertEquals(JsonPrimitive("up"), tap[1]["action"])
        assertFalse("text" in BrowserInput.backspace.last().json)
        val compose = BrowserInput.Compose("hel").json
        assertEquals(JsonPrimitive("compose"), compose["type"])
        assertEquals(JsonPrimitive(3), compose["selectionEnd"])
    }

    @Test
    fun wheelsInARowCoalesce() {
        val queue = mutableListOf<BrowserInput>()
        BrowserInput.coalesce(queue, BrowserInput.Wheel(1.0, 1.0, 0.0, 10.0))
        BrowserInput.coalesce(queue, BrowserInput.Wheel(5.0, 5.0, 2.0, 15.0))
        assertEquals(listOf(BrowserInput.Wheel(1.0, 1.0, 2.0, 25.0)), queue)
        BrowserInput.coalesce(queue, BrowserInput.Text("a"))
        BrowserInput.coalesce(queue, BrowserInput.Wheel(0.0, 0.0, 0.0, 1.0))
        assertEquals(3, queue.size)
    }

    @Test
    fun mapsAPointOnTheDrawnFrameIntoThePage() {
        val meta = FrameMeta(deviceWidth = 824.0, deviceHeight = 1400.0, pageScaleFactor = 2.0)
        assertEquals(206.0 to 350.0, pagePoint(412.0, 700.0, 0.0, 0.0, 824.0, 1400.0, meta))
        assertEquals(0.0 to 100.0, pagePoint(10.0, 110.0, 10.0, 10.0, 412.0, 700.0, FrameMeta(412.0, 700.0)))
    }

    private fun setup(json: String) = BrowserSetup.of(wireJson.parseToJsonElement(json))

    @Test
    fun readsTheSetupState() {
        assertEquals(BrowserSetup.SettingUp(42), setup("""{"state":"setting_up","percent":41.6}"""))
        assertEquals(BrowserSetup.SettingUp(99), setup("""{"state":"setting_up","percent":100}"""))
        assertNull(setup("""{"state":"ready"}"""))
        assertNull(setup("""{"state":"absent"}"""))
        assertNull(setup("""{"state":"something_new"}"""))
        val network = setup("""{"state":"failed","reason":"network","host":"cdn.playwright.dev"}""")!!
        assertEquals("It couldn't reach cdn.playwright.dev.", network.because)
        assertTrue(network.retries)
        assertEquals("Its disk is full.", setup("""{"state":"failed","reason":"disk"}""")?.because)
        assertEquals(BrowserSetup.Failed("other", null), setup("""{"state":"failed","reason":"gremlins","detail":"x"}"""))
        val unsupported = setup("""{"state":"failed","reason":"unsupported"}""")!!
        assertFalse(unsupported.retries)
        assertEquals("This server's system isn't supported yet.", unsupported.because)
    }

    @Test
    fun readsTheTabsList() {
        val list = wireJson.decodeFromString(ServerBrowserList.serializer(), """
            {"sessionId":"s","tabs":[{"id":1,"url":"https://linear.app/login","title":"Log in","loading":false,"discarded":false,"opener":null},
             {"id":2,"url":"about:blank","title":""}],"agentTab":1,"driver":{"id":4,"device":"Ismat's Mac","connected":true}}
        """)
        assertEquals(listOf(1, 2), list.tabs.map { it.id })
        assertEquals("Ismat's Mac", list.driver?.device)
        assertEquals("linear.app/login", bareUrl(list.tabs[0].url))
        assertEquals("localhost:8765", bareUrl("http://localhost:8765/"))
        assertEquals("example.com/a/", bareUrl("https://www.example.com/a/"))
        assertFalse(list.tabs[0].googleRefused)
    }

    @Test
    fun readsGoogleRefusingATab() {
        val list = wireJson.decodeFromString(ServerBrowserList.serializer(), """
            {"sessionId":"s","tabs":[{"id":1,"url":"https://accounts.google.com/v3/signin/rejected","title":"Couldn't sign you in","googleRefused":true}]}
        """)
        assertTrue(list.tabs[0].googleRefused)
    }

    @Test
    fun pointsTheReaderAtAMacByTheNameMachinesLists() {
        assertEquals("Google won't sign you in on worker-ai. Use a task on Ismats\u2011MacBook\u2011Pro instead.",
            googleRefusedLine("worker-ai", "Ismats-MacBook-Pro"))
        assertEquals("Google won't sign you in on worker-ai. Use a task on a Mac instead.", googleRefusedLine("worker-ai", null))
    }
}
