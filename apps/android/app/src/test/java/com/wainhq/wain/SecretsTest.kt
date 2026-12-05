package com.wainhq.wain

import com.wainhq.wain.model.SecretField
import com.wainhq.wain.model.cardAsks
import com.wainhq.wain.model.matchSecrets
import com.wainhq.wain.model.secretCard
import com.wainhq.wain.model.secretCardReady
import com.wainhq.wain.model.secretReply
import com.wainhq.wain.wire.AgentEvent
import com.wainhq.wain.wire.Payload
import com.wainhq.wain.wire.jsonOf
import com.wainhq.wain.wire.wireJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SecretsTest {
    private val names = listOf("GITHUB_TOKEN", "NPM_TOKEN", "OPENAI_API_KEY", "GH_TOKEN")

    @Test fun emptySearchKeepsAll() = assertEquals(names, matchSecrets(names, "  "))

    @Test fun matchesPartCaseAside() {
        assertEquals(listOf("NPM_TOKEN"), matchSecrets(names, "npm"))
        assertEquals(listOf("OPENAI_API_KEY"), matchSecrets(names, "Api"))
    }

    @Test fun underscoreIsASpaceAndEveryWordCounts() {
        assertEquals(listOf("GITHUB_TOKEN"), matchSecrets(names, "github token"))
        assertEquals(listOf("GH_TOKEN"), matchSecrets(names, "gh_tok"))
        assertEquals(listOf("GITHUB_TOKEN", "NPM_TOKEN", "GH_TOKEN"), matchSecrets(names, "token"))
    }

    @Test fun nothingMatches() = assertEquals(emptyList<String>(), matchSecrets(names, "stripe"))

    private fun ask(id: String, name: String, group: String? = null, closest: String? = null): AgentEvent {
        val extra = (group?.let { ""","group":"$it"""" } ?: "") + (closest?.let { ""","closest":"$it","savedNames":["$it"]""" } ?: "")
        return AgentEvent.decode(wireJson.parseToJsonElement(
            """{"id":"e$id","sessionId":"s","payload":{"type":"secret_requested","requestId":"$id","name":"$name","reason":"r"$extra}}""",
        ))!!
    }

    private val AgentEvent.secret get() = (payload as Payload.SecretRequested).request

    @Test fun aGroupDrawsOneCardWhereItsFirstAskStands() {
        val asks = listOf(ask("1", "A", "g"), ask("2", "LONE"), ask("3", "B", "g"), ask("4", "C", "g"))
        assertEquals(listOf("1", "3", "4"), secretCard(asks, asks[0].secret).map { it.requestId })
        assertEquals(emptyList<String>(), secretCard(asks, asks[2].secret).map { it.requestId })
        assertEquals(listOf("2"), secretCard(asks, asks[1].secret).map { it.requestId })
        assertEquals(listOf("e1", "e2"), cardAsks(asks).map { it.id })
        assertEquals(listOf("g", "e2"), cardAsks(asks).map { it.slot })
        // The first answered elsewhere, the next one leads, in the same slot.
        val later = asks.drop(1)
        assertEquals(listOf("3", "4"), secretCard(later, later[1].secret).map { it.requestId })
        assertEquals(listOf("e2", "g"), cardAsks(later).map { it.slot })
        assertEquals(listOf("4"), secretCard(listOf(asks[3]), asks[3].secret).map { it.requestId })
    }

    @Test fun eachRowAnswersItsOwnWay() {
        val declined = SecretField(pasting = true, pick = "A", value = "made-up", declined = true)
        assertEquals(mapOf("requestId" to "1"), secretReply("1", declined))
        val saved = SecretField(pasting = false, pick = "B_SAVED", auto = true)
        assertEquals(mapOf("requestId" to "2", "useSaved" to true, "always" to true, "from" to "B_SAVED"), secretReply("2", saved))
        val pasted = SecretField(pasting = true, pick = "C", value = " made-up-value ", auto = true)
        assertEquals(mapOf("requestId" to "3", "value" to "made-up-value", "keep" to true, "always" to true), secretReply("3", pasted))
        val kept = pasted.copy(auto = false, keep = true)
        assertEquals(mapOf("requestId" to "3", "value" to "made-up-value", "keep" to true, "always" to false), secretReply("3", kept))
        // The card's own × declines every row, whatever it holds.
        assertEquals(mapOf("requestId" to "3"), secretReply("3", pasted, declineAll = true))
    }

    @Test fun theAnswersGoOutAsOneCall() {
        val answers = listOf(
            secretReply("1", SecretField(pasting = true, pick = "A", declined = true)),
            secretReply("2", SecretField(pasting = false, pick = "B")),
            secretReply("3", SecretField(pasting = true, pick = "C", value = "made-up")),
        )
        assertEquals(
            """{"sessionId":"s","answers":[{"requestId":"1"},""" +
                """{"requestId":"2","useSaved":true,"always":false,"from":"B"},""" +
                """{"requestId":"3","value":"made-up","keep":false,"always":false}]}""",
            jsonOf("sessionId" to "s", "answers" to answers).toString(),
        )
    }

    @Test fun shareWaitsOnEveryPastedRowNotDeclined() {
        val empty = SecretField(pasting = true, pick = "A")
        val filled = empty.copy(value = "made-up")
        val saved = SecretField(pasting = false, pick = "B")
        assertFalse(secretCardReady(listOf(filled, empty)))
        assertTrue(secretCardReady(listOf(filled, empty.copy(declined = true))))
        assertTrue(secretCardReady(listOf(saved, filled)))
        assertFalse(secretCardReady(listOf(empty.copy(declined = true), saved.copy(declined = true))))
        assertFalse(secretCardReady(listOf(empty.copy(value = "   "))))
    }

    @Test fun aFreshRowOpensOnUseSavedWhereOneComesClose() {
        val close = SecretField.fresh(ask("1", "STRIPE_SECRET_KEY", "g", closest = "STRIPE_KEY").secret)
        assertFalse(close.pasting)
        assertEquals("STRIPE_KEY", close.pick)
        assertTrue(SecretField.fresh(ask("2", "NEW_KEY", "g").secret).pasting)
    }
}
