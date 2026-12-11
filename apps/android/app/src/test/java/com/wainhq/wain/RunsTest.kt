package com.wainhq.wain

import com.wainhq.wain.model.Item
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.model.ToolState
import com.wainhq.wain.model.buildRuns
import com.wainhq.wain.model.chatItems
import com.wainhq.wain.model.outputPath
import com.wainhq.wain.model.runItems
import com.wainhq.wain.model.Releases
import com.wainhq.wain.wire.AgentEvent
import com.wainhq.wain.wire.wireJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RunsTest {
    private val key = SessionKey("srv", "s")

    private fun event(id: String, payload: String, subagent: String? = null): AgentEvent =
        AgentEvent.decode(wireJson.parseToJsonElement(
            """{"id":"$id","sessionId":"s","ts":"2026-11-21T06:00:0${id.last()}Z","payload":$payload${subagent?.let { ",\"subagent\":$it" } ?: ""}}""",
        ))!!

    private val agent = """{"id":"t1","label":"local_agent"}"""
    private val shell = """{"id":"b1","label":"local_bash"}"""

    private val events = listOf(
        event("1", """{"type":"user_message","text":"go"}"""),
        event("2", """{"type":"tool_call_started","callId":"t1","name":"Task","toolType":"subagent_spawn","input":{"prompt":"Look around"}}"""),
        event("3", """{"type":"subagent_started","agentId":"a1","description":"Explore the repo"}""", agent),
        event("4", """{"type":"tool_call_started","callId":"r1","name":"Read","toolType":"file_read","input":{"file_path":"/x"}}""", agent),
        event("5", """{"type":"subagent_progress","agentId":"a1","description":"Reading /x"}""", agent),
        event("6", """{"type":"tool_call_started","callId":"b1","name":"Bash","toolType":"shell","input":{"command":"npm run dev","run_in_background":true}}"""),
        event("7", """{"type":"tool_call_completed","callId":"b1","result":{"text":"Output is being written to: /tmp/tasks/b1.output","isError":false}}"""),
        event("8", """{"type":"subagent_started","agentId":"bash_1","label":"local_bash"}""", shell),
    )

    @Test
    fun runsReadNewestFirstWithTheirLifecycle() {
        val runs = buildRuns(events, key, live = setOf("a1", "bash_1"), busy = true)
        assertEquals(listOf("b1", "t1"), runs.map { it.id })
        val sub = runs[1]
        assertEquals("a1", sub.taskId)
        assertEquals("Explore the repo", sub.title)
        assertEquals("Reading /x", sub.status)
        assertEquals("Look around", sub.brief)
        assertFalse(sub.done)
        assertFalse(sub.shell)
        assertTrue(sub.chat)
        // The run's own work, its lifecycle events left out.
        assertEquals(1, sub.events.size)
        val bash = runs[0]
        assertTrue(bash.shell)
        assertEquals("npm run dev", bash.command)
        assertEquals("/tmp/tasks/b1.output", outputPath(bash.answer))
        assertFalse(bash.done)
    }

    @Test
    fun aRunOutsideTheLiveSetIsOverOnceNothingCouldAnswer() {
        // The child no longer holds the subagent, and the session is idle: no completion is coming.
        val idle = buildRuns(events, key, live = setOf("bash_1"), busy = false)
        assertTrue(idle.first { it.id == "t1" }.done)
        // Busy, and its spawning call unanswered: it may still report.
        val busy = buildRuns(events, key, live = setOf("bash_1"), busy = true)
        assertFalse(busy.first { it.id == "t1" }.done)
        // A shell whose call answered is done once its task is gone.
        assertTrue(buildRuns(events, key, live = emptySet(), busy = true).first { it.id == "b1" }.done)
    }

    @Test
    fun aCompletionClosesTheRun() {
        val done = events + event("9", """{"type":"subagent_completed","agentId":"a1"}""", """{"id":"t1"}""")
        val run = buildRuns(done, key, live = setOf("a1"), busy = true).first { it.id == "t1" }
        assertTrue(run.done)
        // The completion's envelope carries no label, so the first one sticks.
        assertEquals("local_agent", run.label)
    }

    @Test
    fun runItemsDrawTheHandbackAsText() {
        val items = runItems(listOf(
            event("1", """{"type":"user_message","text":"brief"}"""),
            event("2", """{"type":"tool_call_started","callId":"r1","name":"Read","toolType":"file_read","input":{"file_path":"/x"}}"""),
            event("3", """{"type":"tool_call_started","callId":"h1","name":"SubagentHandback","toolType":"other","input":{"message":"All done"}}"""),
            event("4", """{"type":"assistant_text","text":"  "}"""),
        ), done = false)
        assertEquals(3, items.size)
        assertTrue(items[0] is Item.Prompt)
        assertEquals(ToolState.Pending, (items[1] as Item.Tool).call.state)
        assertEquals("All done", (items[2] as Item.Text).text)
        // A finished run's unanswered call is done, not pending forever.
        val read = event("2", """{"type":"tool_call_started","callId":"r1","name":"Read","toolType":"file_read","input":{}}""")
        assertEquals(ToolState.Done, (runItems(listOf(read), done = true)[0] as Item.Tool).call.state)
    }

    @Test
    fun openCodeShowsTheSpawningResultAsTheCompletedChildReply() {
        val started = events.take(3).map { it.copy(harness = "opencode") }
        val answer = event("4", """{"type":"tool_call_completed","callId":"t1","result":{"text":"Found the README"}}""")
        val completed = event("5", """{"type":"subagent_completed","agentId":"a1"}""", agent)
        val running = buildRuns(started + answer, key, live = setOf("a1"), busy = true).single()
        assertTrue(running.chatItems(running.events).isEmpty())

        val settled = buildRuns(started + listOf(answer, completed), key, live = emptySet(), busy = false).single()
        assertEquals(listOf(Item.Text("t1:reply", "Found the README")), settled.chatItems(settled.events))
        assertTrue(settled.copy(answer = " ").chatItems(settled.events).isEmpty())
        assertTrue(settled.copy(harness = "claude_code").chatItems(settled.events).isEmpty())
    }

    @Test
    fun releasesCompareNumericallyAndBetasSortBelow() {
        assertTrue(Releases.behind("0.9.3", "0.10.0"))
        assertFalse(Releases.behind("0.10.0", "0.10.0"))
        assertTrue(Releases.behind("0.10.0-beta.2", "0.10.0"))
        assertFalse(Releases.behind("0.11.0-beta.1", "0.10.0"))
        assertEquals("0.10.0", Releases.newest(listOf("cli-v0.9.3", "cli-v0.10.0", "cli-v0.11.0-beta.1", "v0.32.1"), "cli-v"))
        assertEquals("0.32.1", Releases.newest(listOf("cli-v0.9.3", "v0.32.1", "v0.33.0-beta.1"), "v"))
        assertNull(outputPath("no path here"))
    }

    @Test
    fun releasesReadR2FirstAndFallBackToGitHub() {
        val r2 = mapOf(
            "https://downloads.wainhq.com/cli/stable.json" to """{"version":"0.21.0"}""",
            "https://downloads.wainhq.com/updates/stable.json" to """{"version":"0.37.0","platforms":{}}""",
        )
        val github = """[{"tag_name":"cli-v0.20.1-beta.2"},{"tag_name":"cli-v0.20.0"},{"tag_name":"v0.36.0"}]"""
        assertEquals("0.21.0" to "0.37.0", Releases.read { url -> assertNotEquals(Releases.GITHUB, url); r2[url] })
        // One R2 file missing, as before the first stable release that writes it.
        assertEquals("0.20.0" to "0.36.0", Releases.read { url -> if (url == Releases.GITHUB) github else r2[url]?.takeIf { "cli" in url } })
        assertNull(Releases.read { null })
    }
}
