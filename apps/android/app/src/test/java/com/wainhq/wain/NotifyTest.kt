package com.wainhq.wain

import com.wainhq.wain.model.ChatSetting
import com.wainhq.wain.model.NotifyChannels
import com.wainhq.wain.model.NotifySet
import com.wainhq.wain.model.NotifyState
import com.wainhq.wain.model.NotifyWords
import com.wainhq.wain.model.Toggles
import com.wainhq.wain.wire.Payload
import com.wainhq.wain.wire.wireJson
import java.time.Instant
import java.time.ZoneOffset
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class NotifyTest {
    private val utc = ZoneOffset.UTC
    private val now = Instant.parse("2026-12-05T12:00:00Z").toEpochMilli()

    @Test fun newestSwitchesWinByStamp() {
        val old = Toggles(ready = false, at = "2026-12-04T09:00:00.000Z")
        val new = Toggles(asks = false, at = "2026-12-05T09:00:00.000Z")
        assertEquals(new, Toggles.newest(listOf(old, Toggles(), new)))
        assertEquals(old, Toggles.newest(listOf(Toggles(), old)))
        assertEquals(Toggles(), Toggles.newest(emptyList()))
    }

    @Test fun carriedSwitchesLoseToAnyChoiceMade() {
        val carried = Toggles(ready = false, at = Toggles.CARRIED_AT)
        val chosen = Toggles(asks = false, at = "2026-12-04T10:00:00.000Z")
        assertEquals(chosen, Toggles.newest(listOf(carried, chosen)))
        // Still newer than a server that never had any, so it reaches that one.
        assertEquals(carried, Toggles.newest(listOf(Toggles(), carried)))
    }

    @Test fun stampIsTheServersFormat() {
        assertEquals("2026-12-05T09:04:05.120Z", Toggles.stamp(Instant.parse("2026-12-05T09:04:05.12Z")))
    }

    @Test fun oldKindsCarryOver() {
        // Asks stays on while either of its two old kinds was on; failures followed Done.
        val off = setOf("permission", "done")
        assertEquals(Toggles(asks = true, messages = false, ready = true, failures = false), Toggles.carried { it !in off })
        assertEquals(Toggles(asks = false), Toggles.carried { it !in setOf("permission", "question") })
        assertEquals(Toggles(), Toggles.carried { true })
    }

    @Test fun aSessionsOwnSettingWinsAndExpiredOnesGo() {
        val state = NotifyState(
            chats = listOf(
                ChatSetting("bot:B", "muted", "2026-12-04T10:00:00Z", by = "Wain Bot"),
                ChatSetting("task", "everything", "2026-12-05T10:00:00Z", until = "2026-12-05T11:00:00Z"),
                ChatSetting("other", "loud", "2026-12-05T10:00:00Z"),
            ),
        )
        assertEquals("muted", state.setting("chat", "B", now)?.mode)
        // Only a bot's row or chat passes its bot; a task row passes its own id alone.
        assertNull(state.setting("chat", null, now))
        // The task's own Everything ran out an hour ago, so the bot's Muted shows through.
        assertEquals("bot:B", state.setting("task", "B", now)?.chat)
        assertEquals("everything", state.setting("task", "B", Instant.parse("2026-12-05T10:30:00Z").toEpochMilli())?.mode)
        // A mode this build cannot spell draws no bell.
        assertNull(state.setting("other", null, now))
    }

    @Test fun undoShowsWhileTheChatHoldsTheChange() {
        val muted = NotifySet("bot:B", "Designer", "muted", null, null)
        val held = NotifyState(chats = listOf(ChatSetting("bot:B", "muted", "2026-12-04T10:00:00Z")))
        assertTrue(held.holds(muted, now))
        assertFalse(NotifyState().holds(muted, now))
        assertFalse(NotifyState(chats = listOf(ChatSetting("bot:B", "everything", "x"))).holds(muted, now))
        val reset = NotifySet("bot:B", "Designer", null, null, null)
        assertTrue(NotifyState().holds(reset, now))
        assertFalse(held.holds(reset, now))
    }

    @Test fun wordsMatchTheDesktop() {
        val muted = ChatSetting("bot:B", "muted", "2026-12-04T10:00:00Z", by = "Wain Bot")
        assertEquals("Muted", NotifyWords.label(muted, utc))
        assertEquals(
            "Muted since 4 Dec" to "Questions and approvals still come through. You asked Wain Bot. Ask any bot to change it.",
            NotifyWords.explained(muted, utc),
        )
        val timed = ChatSetting("t", "mutedCompletely", "2026-12-05T13:10:00Z", until = "2026-12-05T15:40:00Z", by = "Designer")
        assertEquals("Muted completely until 15:40", NotifyWords.label(timed, utc))
        assertEquals(
            "Muted completely until 15:40" to "Nothing notifies you, not even questions and approvals. You asked Designer at 13:10. Ask any bot to change it.",
            NotifyWords.explained(timed, utc),
        )
        assertEquals(
            "Every reply and every message here notifies you. Ask any bot to change it.",
            NotifyWords.explained(ChatSetting("t", "everything", "2026-12-05T13:10:00Z"), utc).second,
        )
        assertEquals("Muted Designer", NotifyWords.line(NotifySet("c", "Designer", "muted", null, null), utc))
        assertEquals("Everything for Fix the login redirect loop", NotifyWords.line(NotifySet("c", "Fix the login redirect loop", "everything", null, null), utc))
        assertEquals("Muted completely X until 15:40", NotifyWords.line(NotifySet("c", "X", "mutedCompletely", "2026-12-05T15:40:00Z", null), utc))
        assertEquals("Back to your settings for X", NotifyWords.line(NotifySet("c", "X", null, null, null), utc))
    }

    @Test fun pushesFileByGroupElseByKind() {
        assertEquals("failures", NotifyChannels.group("failures", "done"))
        assertEquals("asks", NotifyChannels.group("asks", "done"))
        assertEquals("messages", NotifyChannels.group(null, "done"))
        assertEquals("asks", NotifyChannels.group(null, "permission"))
        assertEquals("asks", NotifyChannels.group(null, "question"))
        assertEquals("ready", NotifyChannels.group(null, "ready"))
        assertEquals("messages", NotifyChannels.group("loud", "done"))
        assertEquals("wain.failures", NotifyChannels.id("failures"))
    }

    @Test fun stateDecodesLeniently() {
        val o = wireJson.parseToJsonElement(
            """{"toggles":{"asks":false,"messages":true,"ready":true,"failures":null,"at":"2026-12-05T09:00:00.000Z"},
               "chats":[{"chat":"bot:B","mode":"muted","since":"2026-12-04T10:00:00Z","until":null,"by":"Wain Bot"},{"mode":"muted"}]}""",
        )
        val state = NotifyState.decode(o)!!
        assertEquals(Toggles(asks = false, at = "2026-12-05T09:00:00.000Z"), state.toggles)
        assertEquals(listOf("bot:B"), state.chats.map { it.chat })
        assertNull(NotifyState.decode(null))
    }

    @Test fun notifySetDecodes() {
        val o = wireJson.parseToJsonElement(
            """{"type":"notify_set","chat":"bot:B","name":"Designer","mode":"muted",
               "previous":{"chat":"bot:B","mode":"everything","since":"2026-12-01T10:00:00Z","until":"2026-12-06T10:00:00Z","by":"Senior Engineer"}}""",
        ) as JsonObject
        val p = Payload.decode(o) as Payload.NotifySetLine
        assertEquals("muted", p.set.mode)
        assertEquals("2026-12-06T10:00:00Z", p.set.previous?.until)
        val reset = Payload.decode(wireJson.parseToJsonElement("""{"type":"notify_set","chat":"c","name":"X","mode":null}""") as JsonObject)
        assertNull((reset as Payload.NotifySetLine).set.mode)
        // A shape this build cannot read costs the line, never the event list.
        assertEquals(Payload.Other("notify_set"), Payload.decode(wireJson.parseToJsonElement("""{"type":"notify_set"}""") as JsonObject))
    }
}
