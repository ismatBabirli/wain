package com.wainhq.wain.model

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable
import java.net.URI

// The desktop's lib/issueLinks.ts (#191): which words in an agent's message become issue, PR and
// ticket links, and where a tap on one goes. Its cases are the desktop's
// issueLinks.fixture.json, which IssueLinksTest reads by path.

/** A Linear workspace as a chat needs it: `https://linear.app/<urlKey>/issue/…`, and every team key, retired teams too. */
@Serializable
data class LinearWorkspace(val urlKey: String = "", val teamKeys: List<String> = emptyList())

/** What a link names, in the words the desktop's `issue_link` event reports it by. */
enum class IssueKind(val wire: String) { LinearTicket("linear_ticket"), GithubIssue("github_issue"), GithubPr("github_pr") }

/** What an issue, PR or ticket URL names. [identifier] is what `get_issue` reads it by: `PLO-637`, or `owner/repo#84`. */
data class IssueTarget(val kind: IssueKind, val identifier: String, val workspace: String? = null, val repo: String? = null)

private val linearId = Regex("^[A-Za-z][A-Za-z0-9]*-[0-9]+$")

/** The issue, PR or ticket [href] points at, or null for any other link. github.com and linear.app alone. */
fun classifyIssueUrl(href: String): IssueTarget? {
    val url = runCatching { URI(href) }.getOrNull() ?: return null
    if (url.scheme?.lowercase() !in setOf("https", "http")) return null
    val host = url.host?.lowercase()?.removePrefix("www.") ?: return null
    val parts = url.rawPath.orEmpty().split("/").filter { it.isNotEmpty() }
    if (host == "linear.app") {
        val workspace = parts.getOrNull(0) ?: return null
        val identifier = parts.getOrNull(2)?.takeIf { parts[1] == "issue" && linearId.matches(it) } ?: return null
        return IssueTarget(IssueKind.LinearTicket, identifier.uppercase(), workspace = workspace)
    }
    if (host == "github.com") {
        if (parts.size < 4 || !parts[3].all { it in '0'..'9' }) return null
        val kind = when (parts[2]) { "issues" -> IssueKind.GithubIssue; "pull" -> IssueKind.GithubPr; else -> return null }
        val repo = "${parts[0]}/${parts[1]}"
        return IssueTarget(kind, "$repo#${parts[3]}", repo = repo)
    }
    return null
}

/** A bare reference found in a run of prose: `[start, end)` and where it links. */
data class IssueMatch(val start: Int, val end: Int, val href: String)

/** A character a reference may not sit against: it would be part of a word, path, branch, URL or query string. */
private fun joined(c: Char) = c.isAsciiAlnum() || c in "_/\\.-#@:=+&?%$~"

private fun Char.isAsciiAlnum() = this in 'A'..'Z' || this in 'a'..'z' || this in '0'..'9'

/** A `.` or `:` ends a sentence after a reference, but before a letter or digit it is a file name or a locator. */
private fun standsAlone(text: String, start: Int, end: Int): Boolean {
    if (start > 0 && joined(text[start - 1])) return false
    val next = text.getOrNull(end) ?: return true
    if (next == '.' || next == ':') return text.getOrNull(end + 1)?.isAsciiAlnum() != true
    return !joined(next)
}

// `[0-9]`, not `\d`: Android's ICU regex counts every script's digits.
private val bareLinear = Regex("#?([A-Z][A-Z0-9]*)-([0-9]+)")
// GitHub's own rules: an owner is letters, digits and inner hyphens; a repo adds `.` and `_`.
private val repoRef = Regex("([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)/([A-Za-z0-9._-]+)#([0-9]+)")

/**
 * Every bare reference in [text], a run of prose with no markdown left in it: `PLO-637` or
 * `#PLO-637` where PLO is one of the workspace's team keys, in capitals, and `owner/repo#84`.
 * **Never a bare `#84`**: a number alone names no repository. Code and links are the caller's to skip.
 */
fun findIssueRefs(text: String, workspace: LinearWorkspace?): List<IssueMatch> {
    val found = mutableListOf<IssueMatch>()
    for (m in repoRef.findAll(text)) {
        val (owner, repo, number) = m.destructured
        if (repo == "." || repo == ".." || !standsAlone(text, m.range.first, m.range.last + 1)) continue
        found += IssueMatch(m.range.first, m.range.last + 1, "https://github.com/$owner/$repo/issues/$number")
    }
    val keys = workspace?.teamKeys?.toSet().orEmpty()
    if (keys.isNotEmpty()) for (m in bareLinear.findAll(text)) {
        val (key, number) = m.destructured
        val start = m.range.first
        val end = m.range.last + 1
        if (key !in keys || !standsAlone(text, start, end) || found.any { it.start < end && start < it.end }) continue
        found += IssueMatch(start, end, "https://linear.app/${workspace!!.urlKey}/issue/$key-$number")
    }
    return found.sortedBy { it.start }
}

/** What [routeIssueLink] needs from the app, passed in so a test can stand each one in. */
class RouteContext(
    val workspace: LinearWorkspace?,
    val githubConnected: Boolean,
    /** The GitHub repos of the attached projects, `owner/repo`. */
    val attachedRepos: suspend () -> List<String>,
    /** `get_issue`'s answer, or null where it has none. */
    val read: suspend (identifier: String) -> IssueDetail?,
    /** How long the whole check may take before the browser is the answer. */
    val timeoutMs: Long,
)

/**
 * Where a tap goes: [detail] to open on the issue screen, or null for the browser. [kind] is what
 * the read found, so an issue URL that is really a PR reports as one, and [url] is that PR's own.
 */
data class IssueRoute(val detail: IssueDetail?, val kind: IssueKind, val url: String? = null)

/**
 * Every PR, another workspace, a repo no attached project has, and anything the server cannot
 * read in about a second go to the browser; a readable ticket or attached repo's issue opens here.
 */
suspend fun routeIssueLink(target: IssueTarget, ctx: RouteContext): IssueRoute {
    val browser = IssueRoute(null, target.kind)
    if (target.kind == IssueKind.GithubPr) return browser
    if (target.kind == IssueKind.LinearTicket) {
        if (!ctx.workspace?.urlKey.equals(target.workspace, ignoreCase = true)) return browser
    } else if (!ctx.githubConnected) return browser
    val detail = withTimeoutOrNull(ctx.timeoutMs) {
        var asked = target.identifier
        if (target.kind == IssueKind.GithubIssue) {
            // Read under the attached repo's own spelling: the identifier the read answers with is what its tasks are matched on.
            val attached = ctx.attachedRepos().firstOrNull { it.equals(target.repo, ignoreCase = true) } ?: return@withTimeoutOrNull null
            asked = attached + asked.substring(asked.lastIndexOf('#'))
        }
        try {
            ctx.read(asked)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            null
        }
    } ?: return browser
    // `gh issue view` answers a PR's number too, with its `/pull/` URL.
    if (Regex("/pull/[0-9]+").containsMatchIn(detail.issue.url)) return IssueRoute(null, IssueKind.GithubPr, detail.issue.url)
    return IssueRoute(detail, target.kind)
}
