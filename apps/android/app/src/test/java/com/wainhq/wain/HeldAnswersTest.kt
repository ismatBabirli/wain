package com.wainhq.wain

import com.wainhq.wain.model.HeldAnswers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** A card answered while its server was down is held, known again on reconnect, and flushed in order. */
class HeldAnswersTest {
    private fun held(server: String, cmd: String, vararg ids: String) =
        HeldAnswers.Held(server, cmd, JsonObject(emptyMap()), ids.toList())

    @Test fun a_held_answer_is_known_by_its_request() {
        val answers = HeldAnswers()
        answers.hold(held("box", "respond_permission", "r1", "r2"))
        assertTrue(answers.has("r1"))
        assertTrue(answers.has("r2"))
        assertFalse(answers.has("r3"))
        assertFalse(answers.has(null))
    }

    @Test fun flush_sends_oldest_first_and_drops_each() = runBlocking {
        val answers = HeldAnswers()
        answers.hold(held("box", "respond_permission", "r1"))
        answers.hold(held("box", "answer_questions", "r2"))
        answers.hold(held("other", "respond_permission", "r3"))
        val sent = mutableListOf<String>()
        answers.flush("box", up = { true }) { sent += it.cmd }
        assertEquals(listOf("respond_permission", "answer_questions"), sent)
        assertFalse(answers.has("r1"))
        assertFalse(answers.has("r2"))
        assertTrue(answers.has("r3"), "another server's answers are not this flush's to send")
    }

    @Test fun a_flush_that_loses_its_server_keeps_the_rest() = runBlocking {
        val answers = HeldAnswers()
        answers.hold(held("box", "respond_permission", "r1"))
        answers.hold(held("box", "answer_questions", "r2"))
        var up = true
        answers.flush("box", up = { up }) { up = false; throw RuntimeException("not connected") }
        assertTrue(answers.has("r1"))
        assertTrue(answers.has("r2"))
    }

    @Test fun a_refused_answer_is_dropped_not_retried_forever() = runBlocking {
        val answers = HeldAnswers()
        answers.hold(held("box", "respond_permission", "r1"))
        answers.flush("box", up = { true }) { throw RuntimeException("no pending permission request r1") }
        assertFalse(answers.has("r1"))
    }
}
