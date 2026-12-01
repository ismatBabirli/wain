package com.wainhq.wain

import com.wainhq.wain.model.Diagrams
import com.wainhq.wain.model.Drawing
import com.wainhq.wain.model.Fit
import com.wainhq.wain.model.MdBlock
import com.wainhq.wain.model.fit
import com.wainhq.wain.model.markdownBlocks
import com.wainhq.wain.model.prBodyMarkdown
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DiagramsTest {
    /** A sequence diagram fenced in a PR body as GitHub takes it, CRLF and all. */
    @Test
    fun aMermaidFenceInAPrBodyKeepsItsLanguage() {
        val body = "## Flow\r\n\r\n```mermaid\r\nsequenceDiagram\r\n    A->>B: hello\r\n```\r\n\r\nDone."
        val code = markdownBlocks(prBodyMarkdown(body)).filterIsInstance<MdBlock.Code>().single()
        assertEquals(MdBlock.Code("sequenceDiagram\n    A->>B: hello", "mermaid", closed = true), code)
    }

    @Test
    fun aFenceNamesItsLanguageByItsFirstWord() {
        val blocks = markdownBlocks("```Mermaid title=\"x\"\ngraph TD\n```\n\n```\nplain\n```\n\n```  kotlin\nval x = 1\n```")
            .filterIsInstance<MdBlock.Code>()
        assertEquals(listOf("mermaid", "", "kotlin"), blocks.map { it.language })
    }

    /** A reply still streaming leaves its fence open, and a half-written diagram stays code. */
    @Test
    fun anUnclosedFenceSaysSo() {
        val code = markdownBlocks("Here:\n```mermaid\ngraph TD\n  A-->").filterIsInstance<MdBlock.Code>().single()
        assertEquals("mermaid", code.language)
        assertFalse(code.closed)
    }

    @Test
    fun aDiagramFitsItsRoomBetweenItsFloorAndItsOwnWidth() {
        // Narrower than the room: its own size, centred in a view as wide as the room.
        assertEquals(Fit(300f, 100f), fit(Drawing("", 200f, 100f), 300f))
        // A little wider: shrunk to the room.
        assertEquals(Fit(300f, 75f), fit(Drawing("", 400f, 100f), 300f))
        // Far wider: held at 0.7 of its size, wider than the room, so it scrolls.
        assertEquals(Fit(700f, 350f), fit(Drawing("", 1000f, 500f), 300f))
        // A fractional height rounds up, so the picture's last row is never cut.
        assertEquals(Fit(300f, 34f), fit(Drawing("", 300f, 33.2f), 300f))
    }

    @Test
    fun drawingsAreKeptPerModeAndRefusalsForBoth() {
        val drawing = Drawing("<svg/>", 10f, 10f)
        Diagrams.keep("graph TD; kept", dark = true, drawing)
        assertEquals(drawing, Diagrams.drawn("graph TD; kept", dark = true))
        assertNull(Diagrams.drawn("graph TD; kept", dark = false))
        Diagrams.refuse("not a diagram")
        assertTrue(Diagrams.refused("not a diagram"))
        for (i in 0 until 40) Diagrams.keep("graph TD; $i", dark = true, drawing)
        assertNull("the oldest goes past the cap", Diagrams.drawn("graph TD; kept", dark = true))
        assertEquals(drawing, Diagrams.drawn("graph TD; 39", dark = true))
    }

    /** The page loads these by name, and only these are served. */
    @Test
    fun thePageAndMermaidAreBundled() {
        val dir = File("src/main/assets/mermaid")
        val page = File(dir, "diagram.html").readText()
        assertTrue(page.contains("script-src 'self'"))
        assertTrue(page.contains("<script src=\"diagram.js\">"))
        assertTrue(File(dir, "diagram.js").readText().contains("\"mermaid.tiny.js\""))
        assertTrue(File(dir, "mermaid.tiny.js").readText().contains("globalThis[\"mermaid\"]"))
    }
}
