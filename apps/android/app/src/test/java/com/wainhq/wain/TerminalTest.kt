package com.wainhq.wain

import com.wainhq.wain.model.ExtraKey
import com.wainhq.wain.model.Item
import com.wainhq.wain.model.OutputCursor
import com.wainhq.wain.model.TerminalInfo
import com.wainhq.wain.model.TerminalStatus
import com.wainhq.wain.model.addingQuote
import com.wainhq.wain.model.backgroundSummary
import com.wainhq.wain.model.backgroundTerminals
import com.wainhq.wain.model.buildTurns
import com.wainhq.wain.model.ownTerminals
import com.wainhq.wain.model.isTerminalReply
import com.wainhq.wain.model.pasteNeedsAsk
import com.wainhq.wain.model.sortedTerminals
import com.wainhq.wain.wire.AgentEvent
import com.wainhq.wain.wire.decodeOrNull
import com.wainhq.wain.wire.wireJson
import java.time.OffsetDateTime
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The built-in terminal on the phone (#271): the wire's terminal, what its bars and rows say,
 * output fed once across an attach, the extra keys, the emulator's answers kept off the shell,
 * and the transcript's row for the agent's command.
 */
class TerminalTest {
    private fun info(json: String): TerminalInfo = decodeOrNull<TerminalInfo>(wireJson.parseToJsonElement(json))!!
    private val now = OffsetDateTime.parse("2026-12-05T12:12:00Z")

    @Test fun decodesTheCoresTerminalAndToleratesMissingFields() {
        val t = info("""
            {"id":"t1","sessionId":"s","number":2,"name":"Terminal 2","customName":false,"openedBy":"agent",
             "cwd":"/Users/ismat/wain","createdAt":"2026-12-05T12:00:00Z","kept":false,
             "command":{"text":"npm run dev","by":"agent","since":"2026-12-05T12:00:00Z"},
             "ports":[5173],"needsYou":false,"agent":{"state":"running","command":"npm run dev"},
             "stopPending":false,"cols":80,"rows":24,"driver":{"client":"c1","label":"MacBook"},"end":4096,"integrated":true,
             "aNewerField":{"x":1}}
        """)
        assertEquals("npm run dev", t.title)
        assertTrue(t.byAgent)
        assertEquals(listOf(5173), t.ports)
        assertEquals("MacBook", t.driver?.label)
        assertEquals(80, t.cols)

        val bare = info("""{"id":"t2","sessionId":"s","ended":{"reason":"exit","code":0}}""")
        assertEquals("Terminal", bare.name)
        assertTrue(bare.isEnded)
        assertFalse(bare.isPrivate)
        assertTrue("a Cloud sign-in's terminal", info("""{"id":"t3","sessionId":"s","private":true}""").isPrivate)
        assertFalse("absent on an older server reads as shown", bare.background)
        assertTrue("routine agent work (#425)", info("""{"id":"t4","sessionId":"s","openedBy":"agent","background":true}""").background)
    }

    @Test fun theBarSaysWhatMattersMost() {
        val agent = info("""{"id":"a","sessionId":"s","agent":{"state":"typing","command":"npm test"},"command":{"text":"npm test","by":"agent","since":"2026-12-05T12:00:00Z"}}""")
        assertEquals(TerminalStatus(TerminalStatus.Kind.Agent, "Claude Code is typing", "npm test"), agent.status("Claude Code", now))

        val started = info("""{"id":"b","sessionId":"s","command":{"text":"npm run dev","by":"agent","since":"2026-12-05T12:00:00Z"}}""")
        assertEquals(TerminalStatus(TerminalStatus.Kind.Running, "Claude Code started it", "npm run dev · 12 min"), started.status("Claude Code", now))
        assertEquals("Claude Code started it · 12 min", started.subtitle("Claude Code", now))

        val mine = info("""{"id":"c","sessionId":"s","command":{"text":"make","by":"user","since":"2026-12-05T10:00:00Z"}}""")
        assertEquals("Running · 2 h", mine.status("Codex", now).title)

        val failed = info("""{"id":"d","sessionId":"s","lastCommand":"npm test","lastExit":1}""")
        assertEquals(TerminalStatus(TerminalStatus.Kind.Failed, "Exited · code 1", "npm test"), failed.status("Codex", now))

        val idle = info("""{"id":"e","sessionId":"s","cwd":"/home/dev/app"}""")
        assertEquals(TerminalStatus(TerminalStatus.Kind.Idle, "Ready", "~/app"), idle.status("Codex", now))
        assertEquals("Yours · ~/app", idle.subtitle("Codex"))

        val restarted = info("""{"id":"f","sessionId":"s","ended":{"reason":"restart","code":130}}""")
        assertEquals("Ended when its server restarted · code 130", restarted.status("Codex").title)

        val asks = info("""{"id":"g","sessionId":"s","needsYou":true,"waiting":"password","name":"sudo"}""")
        assertEquals("Needs you", asks.subtitle("Codex"))
        assertEquals("sudo, needs you", asks.spoken("Codex"))
    }

    @Test fun listPutsWhatNeedsYouFirstThenWhatRuns() {
        val list = listOf(
            info("""{"id":"ended","sessionId":"s","number":1,"ended":{"reason":"exit"}}"""),
            info("""{"id":"idle","sessionId":"s","number":2}"""),
            info("""{"id":"runs","sessionId":"s","number":3,"command":{"text":"x","by":"user","since":""}}"""),
            info("""{"id":"asks","sessionId":"s","number":4,"needsYou":true}"""),
        )
        assertEquals(listOf("asks", "runs", "idle", "ended"), sortedTerminals(list).map { it.id })
    }

    @Test fun backgroundRunsStayOutOfTheReadersOwnListAndCountWords() {
        val sudo = info("""{"id":"sudo","sessionId":"s","number":3,"name":"Terminal 3","openedBy":"agent","background":true,"needsYou":true,"waiting":"password","command":{"text":"sudo apt install ffmpeg","by":"agent","since":""}}""")
        val tests = info("""{"id":"tests","sessionId":"s","number":1,"openedBy":"agent","background":true,"command":{"text":"pnpm test src/linear","by":"agent","since":""}}""")
        val mine = info("""{"id":"mine","sessionId":"s","number":2,"openedBy":"user"}""")
        assertEquals("the button counts only the reader's own (#425)", listOf("mine"), ownTerminals(listOf(sudo, tests, mine)).map { it.id })
        assertEquals(listOf("sudo", "tests"), backgroundTerminals(listOf(sudo, tests, mine)).map { it.id })
        assertEquals("1 needs you · sudo apt install ffmpeg", backgroundSummary(listOf(sudo, tests)))
        assertEquals("1 needs you, sudo apt install ffmpeg", backgroundSummary(listOf(sudo, tests), ","))
        assertEquals("1 running · read only", backgroundSummary(listOf(tests)))
        assertEquals("Needs you", sudo.backgroundSubtitle)
        assertEquals("Running · read only", tests.backgroundSubtitle)
        assertEquals("pnpm test src/linear, running, opened by Claude Code, read only", tests.spoken("Claude Code"))
        assertEquals("sudo apt install ffmpeg, needs you, opened by Claude Code", sudo.spoken("Claude Code"))
    }

    @Test fun outputAlreadyFedIsNotFedTwice() {
        val cursor = OutputCursor(5)
        assertArrayEquals("cde".toByteArray(), cursor.take(3, 8, "abcde"))
        assertArrayEquals(ByteArray(0), cursor.take(3, 8, "abcde"))
        // A gap feeds what came, as the desktop does.
        assertArrayEquals("zz".toByteArray(), cursor.take(20, 22, "zz"))
        assertEquals(22L, cursor.fed)
    }

    @Test fun pasteAsksForSeveralLinesOrALongOne() {
        assertFalse(pasteNeedsAsk("npm test"))
        assertFalse(pasteNeedsAsk("npm test\n"))
        assertTrue(pasteNeedsAsk("cd app\nnpm test"))
        assertTrue(pasteNeedsAsk("a".repeat(1001)))
    }

    @Test fun addToChatQuotesTheLinesUnderTheDraft() {
        assertEquals("From npm test:\n```\n  × keeps the session\nAssertionError\n```\n",
            addingQuote(null, "npm test", "  × keeps the session\nAssertionError  \n\n"))
        assertEquals("Why does this fail?\n\nFrom zsh:\n```\nx\n```\n", addingQuote("Why does this fail?\n", "zsh", "x"))
        assertEquals("From zsh:\n```\nx\n```\n", addingQuote("  ", "zsh", "x"))
        assertEquals("From zsh:\n````\na ``` b\n````\n", addingQuote(null, "zsh", "a ``` b"))
    }

    @Test fun theEmulatorsAnswersAreToldApartFromKeys() {
        fun reply(s: String) = isTerminalReply(s.toByteArray())
        // Device kind, cursor place, status, a mode, kitty keys, window size, a colour, a DCS report.
        for (s in listOf("\u001b[?62;22c", "\u001b[>1;10;0c", "\u001b[24;80R", "\u001b[0n", "\u001b[?2004;1\$y", "\u001b[?0u",
            "\u001b[8;24;80t", "\u001b]11;rgb:0a0a/0a0a/0a0a\u0007", "\u001b]10;rgb:ffff/ffff/ffff\u001b\\", "\u001bP1\$r0m\u001b\\",
            "\u001b[?62;22c\u001b[0n")) assertTrue(s, reply(s))
        // What a reader's keys send never matches: arrows, Shift+Tab, Esc, a paste, plain text.
        for (s in listOf("\u001b[A", "\u001bOA", "\u001b[Z", "\u001b", "\u001b[200~ls\u001b[201~", "ls\r", "\u001b[1;5D", "\u001b[97;5u", "\u001b[5~", "c"))
            assertFalse(s, reply(s))
    }

    @Test fun theRowKeepsItsOrderAndShiftTabWaitsInSettings() {
        assertEquals(listOf("esc", "tab", "ctrl", "alt", "←", "↑", "↓", "→", "|", "~"), ExtraKey.parse("").take(10).map { it.label })
        assertFalse(ExtraKey.ShiftTab in ExtraKey.parse(""))
        val picked = listOf(ExtraKey.Tab, ExtraKey.ShiftTab, ExtraKey.Esc)
        assertEquals(picked, ExtraKey.parse(ExtraKey.save(picked)))
        assertEquals(listOf(ExtraKey.Esc, ExtraKey.Up), ExtraKey.parse("esc,bogus,up,esc"))
        assertEquals("Control", ExtraKey.Ctrl.spoken)
        assertEquals('|', ExtraKey.Pipe.char)
        assertNull(ExtraKey.Up.char)
    }

    @Test fun theAgentsCommandIsARowThatOpensItsTerminal() {
        fun event(id: String, payload: String) =
            AgentEvent.decode(wireJson.parseToJsonElement("""{"id":"$id","sessionId":"s","payload":$payload}"""))!!
        val events = listOf(
            event("p", """{"type":"user_message","text":"run the tests"}"""),
            event("r", """{"type":"terminal_command","commandId":"c1","terminalId":"t2","terminal":"Terminal 2","command":"npm test"}"""),
            event("e", """{"type":"terminal_command_ended","commandId":"c1","terminalId":"t2","exitCode":1}"""),
            event("x", """{"type":"terminal_command","commandId":"c2","terminalId":"t2","terminal":"Terminal 2","command":"npm run dev"}"""),
        )
        val rows = buildTurns(events, busy = true)[0].work.filterIsInstance<Item.Terminal>()
        assertEquals(listOf("npm test" to Triple(true, 1, false), "npm run dev" to Triple(false, null, false)),
            rows.map { it.command to Triple(it.ended, it.exitCode, it.stopped) })
        assertEquals(listOf("t2", "t2"), rows.map { it.terminalId })
    }
}
