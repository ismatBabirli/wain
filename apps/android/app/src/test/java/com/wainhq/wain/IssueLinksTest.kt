package com.wainhq.wain

import androidx.compose.ui.text.LinkAnnotation
import com.wainhq.wain.model.Issue
import com.wainhq.wain.model.IssueDetail
import com.wainhq.wain.model.IssueKind
import com.wainhq.wain.model.IssueRoute
import com.wainhq.wain.model.LinearWorkspace
import com.wainhq.wain.model.MdBlock
import com.wainhq.wain.model.RouteContext
import com.wainhq.wain.model.classifyIssueUrl
import com.wainhq.wain.model.findIssueRefs
import com.wainhq.wain.model.markdownBlocks
import com.wainhq.wain.model.routeIssueLink
import com.wainhq.wain.ui.IssueLinks
import com.wainhq.wain.ui.inlineMarkdown
import com.wainhq.wain.wire.wireJson
import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.File

/** #191's cases, the desktop's own fixture, run through this app's markdown. */
class IssueLinksTest {
    private val fixture = wireJson.parseToJsonElement(File("../../desktop/src/lib/issueLinks.fixture.json").readText()).jsonObject
    private val workspace = wireJson.decodeFromJsonElement<LinearWorkspace>(fixture["workspace"]!!)

    private fun texts(block: MdBlock): List<String> = when (block) {
        is MdBlock.Prose -> listOf(block.text)
        is MdBlock.Heading -> listOf(block.text)
        is MdBlock.Quote -> listOf(block.text)
        is MdBlock.Bullets -> block.items.map { it.text }
        is MdBlock.Table -> block.rows.flatten()
        else -> emptyList()
    }

    /** Every issue, PR or ticket link an agent's message renders with, as the fixture lists them; a tap says whether it was bare. */
    private fun linksIn(markdown: String, workspace: LinearWorkspace?): List<Map<String, Any>> {
        var tapped: Boolean? = null
        val links = IssueLinks(workspace) { _, _, bare -> tapped = bare }
        return markdownBlocks(markdown).flatMap(::texts).flatMap { text ->
            val spans = inlineMarkdown(text, links = links, bare = true)
            spans.getLinkAnnotations(0, spans.length).sortedBy { it.start }.mapNotNull { range ->
                val link = range.item as LinkAnnotation.Url
                val target = classifyIssueUrl(link.url) ?: return@mapNotNull null
                tapped = null
                link.linkInteractionListener!!.onClick(link)
                mapOf(
                    "text" to spans.text.substring(range.start, range.end), "url" to link.url, "kind" to target.kind.wire,
                    "identifier" to target.identifier, "bare" to tapped!!,
                )
            }
        }
    }

    @Test
    fun theSharedFixture() {
        for (case in fixture["cases"]!!.jsonArray.map { it.jsonObject }) {
            val ws = if ("workspace" in case) case["workspace"]!!.takeIf { it != JsonNull }?.let { wireJson.decodeFromJsonElement<LinearWorkspace>(it) } else workspace
            val want = case["links"]!!.jsonArray.map { l ->
                l.jsonObject.mapValues { (k, v) -> if (k == "bare") v.jsonPrimitive.boolean else v.jsonPrimitive.content }
            }
            assertEquals(case["name"]!!.jsonPrimitive.content, want, linksIn(case["markdown"]!!.jsonPrimitive.content, ws))
        }
    }

    @Test
    fun classifiesTheFixtureUrls() {
        for (u in fixture["urls"]!!.jsonArray.map { it.jsonObject }) {
            val url = u["url"]!!.jsonPrimitive.content
            val got = classifyIssueUrl(url)?.let { t ->
                listOfNotNull("kind" to t.kind.wire, t.workspace?.let { "workspace" to it }, t.repo?.let { "repo" to it }, "identifier" to t.identifier).toMap()
            }
            val want = (u["target"] as? JsonObject)?.mapValues { it.value.jsonPrimitive.content }
            assertEquals(url, want, got)
        }
    }

    @Test
    fun nothingLinksWithoutAServerThatServesIt() {
        assertEquals("PLO-637 and acme/app#3", inlineMarkdown("PLO-637 and acme/app#3", bare = true).text)
        assertEquals(0, inlineMarkdown("PLO-637 and acme/app#3", bare = true).let { it.getLinkAnnotations(0, it.length).size })
        // An issue body or comment: full links route, bare IDs stay plain.
        val links = IssueLinks(workspace) { _, _, _ -> }
        assertEquals(0, inlineMarkdown("PLO-637 and acme/app#3", links = links).let { it.getLinkAnnotations(0, it.length).size })
    }

    @Test
    fun findIssueRefsLinksNothingLinearWithNoTeamKeys() {
        assertEquals(emptyList<Any>(), findIssueRefs("PLO-637", LinearWorkspace("acme", emptyList())))
        assertEquals(
            listOf("https://github.com/acme/app/issues/2", "https://linear.app/acme/issue/PLO-1"),
            findIssueRefs("acme/app#2 then PLO-1", workspace).map { it.href },
        )
    }

    private fun detail(tracker: String = "linear", identifier: String = "PLO-637", url: String = "https://linear.app/acme/issue/PLO-637/app-attest") =
        IssueDetail(Issue(tracker = tracker, id = "uuid-1", identifier = identifier, title = "App Attest", url = url), null, emptyList(), emptyList())

    private fun ctx(
        workspace: LinearWorkspace? = this.workspace,
        github: Boolean = true,
        repos: List<String> = listOf("Acme/App"),
        timeoutMs: Long = 50,
        read: suspend (String) -> IssueDetail? = { detail() },
    ) = RouteContext(workspace, github, { repos }, read, timeoutMs)

    private val ticket = classifyIssueUrl("https://linear.app/acme/issue/PLO-637")!!
    private val issue = classifyIssueUrl("https://github.com/acme/app/issues/12")!!

    @Test
    fun opensAReadableTicketInTheWorkspace() = runTest {
        assertEquals(IssueRoute(detail(), IssueKind.LinearTicket), routeIssueLink(ticket, ctx()))
    }

    @Test
    fun sendsAnotherWorkspaceOrNoneToTheBrowserWithoutReading() = runTest {
        var reads = 0
        val other = classifyIssueUrl("https://linear.app/other/issue/PLO-637")!!
        assertNull(routeIssueLink(other, ctx { reads++; detail() }).detail)
        assertNull(routeIssueLink(ticket, ctx(workspace = null) { reads++; detail() }).detail)
        assertEquals(0, reads)
    }

    @Test
    fun sendsEveryPrToTheBrowser() = runTest {
        var reads = 0
        val pr = classifyIssueUrl("https://github.com/acme/app/pull/3")!!
        assertEquals(IssueRoute(null, IssueKind.GithubPr), routeIssueLink(pr, ctx { reads++; detail() }))
        assertEquals(0, reads)
    }

    @Test
    fun sendsATicketItCannotReadOrNotInTimeToTheBrowser() = runTest {
        assertEquals(IssueRoute(null, IssueKind.LinearTicket), routeIssueLink(ticket, ctx { throw IllegalStateException("gone") }))
        assertNull(routeIssueLink(ticket, ctx(timeoutMs = 10) { delay(200); detail() }).detail)
    }

    @Test
    fun opensAnAttachedReposIssueReadUnderItsOwnSpelling() = runTest {
        var asked: String? = null
        val route = routeIssueLink(issue, ctx { asked = it; detail("github", it, "https://github.com/Acme/App/issues/12") })
        assertEquals("Acme/App#12", route.detail?.issue?.identifier)
        assertEquals("Acme/App#12", asked)
    }

    @Test
    fun sendsAGithubIssueElsewhereOrWithGithubOffToTheBrowser() = runTest {
        assertNull(routeIssueLink(issue, ctx(repos = listOf("acme/other"))).detail)
        assertNull(routeIssueLink(issue, ctx(github = false)).detail)
    }

    @Test
    fun sendsAnIssueUrlThatIsReallyAPrToTheBrowserAtItsOwnUrl() = runTest {
        val route = routeIssueLink(issue, ctx { detail("github", "acme/app#12", "https://github.com/acme/app/pull/12") })
        assertEquals(IssueRoute(null, IssueKind.GithubPr, "https://github.com/acme/app/pull/12"), route)
    }
}
