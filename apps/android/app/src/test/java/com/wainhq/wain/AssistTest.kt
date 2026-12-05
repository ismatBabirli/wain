package com.wainhq.wain

import com.wainhq.wain.model.Assist
import com.wainhq.wain.wire.SessionItem
import com.wainhq.wain.wire.SlashCommand
import com.wainhq.wain.wire.wireJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.ZoneId
import java.time.ZonedDateTime
import java.util.Locale

/** The desktop's `slash.test.ts` and `mention.test.ts`, on the ported rules, and the auto-continue's time and fields. */
class AssistTest {
    @Test fun slashOpensOnlyOnALeadingSlashWithTheCaretInTheName() {
        assertEquals("", Assist.slashQuery("/", 1))
        assertEquals("rev", Assist.slashQuery("/rev", 4))
        assertEquals("review", Assist.slashQuery("/review some args", 3))
        assertNull(Assist.slashQuery("/review some args", 10))
        assertNull(Assist.slashQuery("see /usr/bin", 6))
        assertNull(Assist.slashQuery("/x", 0))
    }

    @Test fun commandsRankAPrefixAheadOfADescription() {
        val cmds = listOf(
            SlashCommand("compact", "Shrink the context"),
            SlashCommand("railway:deploy", "Ship it"),
            SlashCommand("review", "Review a pull request to deploy"),
            SlashCommand("model", "Switch model", aliases = listOf("m")),
        )
        assertEquals(cmds, Assist.filterCommands(cmds, ""))
        assertEquals(listOf("railway:deploy", "review"), Assist.filterCommands(cmds, "dep").map { it.name })
        assertEquals(listOf("model", "compact"), Assist.filterCommands(cmds, "m").map { it.name })
        assertEquals(emptyList<String>(), Assist.filterCommands(cmds, "zzz").map { it.name })
    }

    @Test fun aPickedCommandKeepsItsArguments() {
        assertEquals(Assist.Edit("/review ", 8), Assist.applyCommand("/rev", "review"))
        assertEquals(Assist.Edit("/review 12", 8), Assist.applyCommand("/re 12", "review"))
    }

    @Test fun mentionsOpenOnAWordStartingWithAt() {
        assertEquals(Assist.Mention(0, 1, ""), Assist.mention("@", 1))
        assertEquals(Assist.Mention(4, 11, "src/ap"), Assist.mention("fix @src/ap now", 7))
        assertEquals("src/app.ts", Assist.mention("fix @src/app.ts now", 8)?.query)
        assertNull(Assist.mention("me@example.com", 5))
        assertNull(Assist.mention("fix @a now", 9))
        // Where a picked command leaves the caret.
        assertNull(Assist.mention("/compact ", 9))
        assertNull(Assist.mention("a b", 2))
    }

    @Test fun aPickedFileLeavesOneSpaceAfterIt() {
        val text = "fix @ap"
        assertEquals(Assist.Edit("fix @src/app.ts ", 16), Assist.applyMention(text, Assist.mention(text, 7)!!, "src/app.ts"))
        val mid = "fix @ap now"
        assertEquals(Assist.Edit("fix @src/app.ts now", 16), Assist.applyMention(mid, Assist.mention(mid, 7)!!, "src/app.ts"))
    }

    @Test fun resetTimeSaysTomorrowPastMidnight() {
        val zone = ZoneId.of("UTC")
        val now = ZonedDateTime.of(2026, 12, 3, 23, 0, 0, 0, zone).toInstant().toEpochMilli()
        fun at(d: Int, h: Int) = ZonedDateTime.of(2026, 12, d, h, 30, 0, 0, zone).toInstant().toEpochMilli()
        // Java's short time puts a narrow no-break space before AM/PM.
        fun plain(s: String) = s.replace(' ', ' ')
        assertEquals("11:30 PM", plain(Assist.resetTime(at(3, 23), now, zone, Locale.US)))
        assertEquals("1:30 AM tomorrow", plain(Assist.resetTime(at(4, 1), now, zone, Locale.US)))
        assertEquals("1:30 AM on Dec 6", plain(Assist.resetTime(at(6, 1), now, zone, Locale.US)))
    }

    @Test fun sessionItemReadsTheContinueFields() {
        val item = wireJson.decodeFromString(SessionItem.serializer(),
            """{"sessionId":"s","continueAt":"2026-12-03T15:40:00Z","continueOff":true,"cut":{"cause":"update","at":"2026-12-03T12:00:00Z"}}""")
        assertEquals("2026-12-03T15:40:00Z", item.continueAt)
        assertEquals(true, item.continueOff)
        assertNotNull(item.cut)
    }
}
