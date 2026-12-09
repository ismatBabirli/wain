package com.wainhq.wain.ui

import android.content.SharedPreferences
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.filled.Pause
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Visibility
import androidx.compose.material.icons.outlined.VisibilityOff
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.wainhq.wain.store.Analytics
import com.wainhq.wain.store.Store
import com.wainhq.wain.wire.decodeOrNull
import com.wainhq.wain.wire.get
import com.wainhq.wain.wire.jsonOf
import com.wainhq.wain.wire.str
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

// CloudProjects.swift, restated: Settings › Cloud › Projects and New task's no-base notice (#259).
// Every read goes through a signed-in server (`cloud_projects`, `cloud_project`…), which passes the
// site's answers through whole. Drawn to "Cloud 6 · Project bases" in Paper ("Wain — Design
// System" › Android — tabs); the words are the desktop's.

@Serializable
data class CloudProjectStep(val at: Int, val of: Int, val name: String)

/** `cloud_projects {org}`: one row per project. */
@Serializable
data class CloudProjectRow(val id: String, val repo: String, val state: String, val builtAt: String? = null, val seconds: Double? = null, val step: CloudProjectStep? = null)

@Serializable
data class CloudProjectRows(val projects: List<CloudProjectRow> = emptyList())

@Serializable
data class CloudRuntime(val tool: String, val version: String = "")

@Serializable
data class CloudApp(val name: String, val path: String = "", val build: String = "", val test: String = "", val enabled: Boolean = true)

@Serializable
data class CloudBuildStep(val name: String, val state: String, val ms: Double? = null, val log: List<String> = emptyList())

@Serializable
data class CloudBuild(
    val status: String,
    val saving: Boolean = false,
    val steps: List<CloudBuildStep> = emptyList(),
    /** The step it is on, failed at or stopped at, from 0. */
    val at: Int? = null,
    /** Why it ended where no step says so, in the site's own words. */
    val reason: String? = null,
    val startedAt: String = "",
    val seconds: Double? = null,
)

@Serializable
data class CloudBase(val builtAt: String? = null, val seconds: Double? = null)

@Serializable
data class CloudWho(val name: String? = null)

@Serializable
data class CloudActivity(val who: CloudWho? = null, val action: String, val names: List<String> = emptyList(), val at: String = "")

@Serializable
data class CloudEnv(val name: String)

/** `cloud_project {org, id}`: the setup's four parts, which are still Detected, the base, the newest build, and activity. Env comes as names alone. */
@Serializable
data class CloudProject(
    val id: String,
    val repo: String,
    val branch: String = "main",
    val env: List<CloudEnv> = emptyList(),
    val runtime: List<CloudRuntime> = emptyList(),
    val install: String = "",
    val apps: List<CloudApp> = emptyList(),
    val detected: List<String> = emptyList(),
    /** Whether the reader can push to the repo; absent from an older site, which reads as yes. */
    val canEdit: Boolean = true,
    val state: String = "not_built",
    val base: CloudBase? = null,
    val build: CloudBuild? = null,
    val activity: List<CloudActivity> = emptyList(),
)

@Serializable
data class CloudProjectAnswer(val project: CloudProject)

@Serializable
data class CloudChange(val part: String, val from: JsonElement? = null, val to: JsonElement? = null)

/** `cloud_project_detect`: what Detect again would change in each part still marked Detected, and the edited parts it leaves. */
@Serializable
data class CloudDetected(val changes: List<CloudChange> = emptyList(), val kept: List<String> = emptyList(), val project: CloudProject)

@Serializable
data class CloudRepoProject(val id: String, val hasBase: Boolean = false)

@Serializable
data class CloudRepoOrg(val id: String, val name: String, val project: CloudRepoProject? = null)

/** `cloud_repo_projects {repo}`: each of the reader's orgs holding the repo's owner, and its project. */
@Serializable
data class CloudRepoProjects(val repo: String, val orgs: List<CloudRepoOrg> = emptyList(), val canPush: Boolean? = null)

/** One project, as a page opens it: through which server, for which org. */
data class CloudProjectRef(val server: String, val org: String, val id: String, val repo: String)

/** Where the no-base notice's Set up goes: the org, and its project of the repo where it has one. */
data class BaseNoticeTarget(val org: String, val project: String?)

/** The page's lines, apart so a test can read them. The same words as the desktop and iPhone. */
object ProjectText {
    const val NOTE = "A base is the project set up once and saved, so Cloud tasks start ready."
    const val ENV_NOTE = "Agents on the machine can read these."
    const val REMOVE = "Its setup and base are deleted. Cloud tasks of this repo start from a bare machine."
    const val NO_RUNTIME = "Nothing found. The machine's own tools are used."
    const val NO_APPS = "No apps found to build or test."
    const val NOTICE_LINE = "Set up once so future Cloud sessions start with dependencies installed."
    const val OPTIONAL_BASE = "A base is optional. Without one, the task installs dependencies as it runs."
    const val PUSH_TITLE = "Push access required"
    const val PUSH_MESSAGE = "You need push access to build a base or start a Cloud task for this project."
    const val SETUP_HINT = "Opens Cloud project setup."
    const val ASK_MAINTAINER = "Ask a repository maintainer for push access."

    private val tools = mapOf(
        "node" to "Node.js", "pnpm" to "pnpm", "yarn" to "Yarn", "bun" to "Bun", "python" to "Python",
        "uv" to "uv", "poetry" to "Poetry", "rust" to "Rust", "go" to "Go",
    )
    fun tool(t: String) = tools[t] ?: t

    private val versions = mapOf(
        "node" to listOf("24", "22", "20", "18"), "pnpm" to listOf("10", "9", "8"), "yarn" to listOf("4", "3", "1"), "bun" to listOf("1"),
        "python" to listOf("3.13", "3.12", "3.11", "3.10"), "uv" to emptyList(), "poetry" to listOf("2", "1.8"),
        "rust" to listOf("stable", "beta", "nightly"), "go" to listOf("1.25", "1.24", "1.23"),
    )

    /** The versions the menu offers, the current one among them, and "" last: the image's own. */
    fun versionChoices(tool: String, current: String): List<String> {
        val list = versions[tool].orEmpty()
        return (if (current.isEmpty() || current in list) list else listOf(current) + list) + ""
    }

    fun version(v: String) = v.ifEmpty { "Default" }

    /** A step's time: "12 s", "1 min 40 s", "2 min". */
    fun stepTime(ms: Double): String {
        val s = maxOf(0, Math.round(ms / 1000).toInt())
        if (s < 60) return "$s s"
        return if (s % 60 == 0) "${s / 60} min" else "${s / 60} min ${s % 60} s"
    }

    /** A whole build's time, to the minute past one: "40 s", "6 min", "1 h 5 min". */
    fun buildTime(seconds: Double): String {
        if (seconds < 60) return "${maxOf(0, Math.round(seconds).toInt())} s"
        val m = Math.round(seconds / 60).toInt()
        if (m < 60) return "$m min"
        return if (m % 60 == 0) "${m / 60} h" else "${m / 60} h ${m % 60} min"
    }

    fun instant(iso: String): Instant? = runCatching { Instant.parse(iso) }.getOrNull()

    /** "3 Dec", in the same words on every phone. */
    fun day(iso: String, zone: ZoneId = ZoneId.systemDefault()): String =
        instant(iso)?.let { DateTimeFormatter.ofPattern("d MMM", Locale.UK).withZone(zone).format(it).replace("Sept", "Sep") }.orEmpty()

    /** "now", "5m", "2h", "1d": how long ago, as Activity says it. */
    fun ago(iso: String, now: Instant = Instant.now()): String {
        val s = maxOf(0L, Duration.between(instant(iso) ?: now, now).seconds)
        return when {
            s < 60 -> "now"
            s < 3600 -> "${s / 60}m"
            s < 86400 -> "${s / 3600}h"
            else -> "${s / 86400}d"
        }
    }

    private fun stepOf(at: Int, of: Int, name: String) = "Step ${at + 1} of $of · $name"

    private fun failedStep(b: CloudBuild?): CloudBuildStep? = b?.at?.let { b.steps.getOrNull(it) }?.takeIf { it.state == "failed" }

    /** The base card's first line: the state, or the step a build failed at. */
    fun stateTitle(p: CloudProject): String = when (p.state) {
        "ready" -> "Ready"
        "out_of_date" -> "Out of date"
        "building" -> "Building"
        "stopped" -> p.build?.reason ?: "Stopped"
        "failed" -> failedStep(p.build)?.let { "Failed at ${it.name}" } ?: "Failed"
        else -> "Not built"
    }

    /** The base card's second line, under its state. */
    fun baseLine(p: CloudProject): String {
        val b = p.build
        val built = p.base?.builtAt?.let { "Built ${day(it)} from ${p.branch} · ${buildTime(p.base.seconds ?: 0.0)}" }.orEmpty()
        return when (p.state) {
            "ready" -> built
            "out_of_date" -> "The setup changed since the last build." + if (built.isEmpty()) "" else " $built"
            "building" -> b?.at?.let { at -> b.steps.getOrNull(at)?.let { stepOf(at, b.steps.size, it.name) } }
                ?: if (b?.saving == true) "Saving the base" else "Starting"
            "stopped" -> b?.at?.let { at -> b.steps.getOrNull(at)?.let { "At step ${at + 1} of ${b.steps.size} · ${it.name}" } }.orEmpty()
            "failed" -> when {
                b == null -> ""
                failedStep(b) == null && b.reason != null -> b.reason
                else -> "${day(b.startedAt)} from ${p.branch} · after ${buildTime(b.seconds ?: 0.0)}"
            }
            else -> "No base yet"
        }
    }

    /** A Projects row's state word, which `not_built` has none of. */
    fun word(state: String): String? =
        mapOf("ready" to "Ready", "out_of_date" to "Out of date", "building" to "Building", "failed" to "Failed", "stopped" to "Stopped")[state]

    /** A Projects row's line after its state word: "Built 3 Dec · 6 min". */
    fun rowLine(r: CloudProjectRow): String = when (r.state) {
        "ready" -> listOfNotNull(r.builtAt?.let { "Built ${day(it)}" }, r.seconds?.let(::buildTime)).joinToString(" · ")
        "out_of_date" -> r.builtAt?.let { "Built ${day(it)}" }.orEmpty()
        "building" -> r.step?.let { stepOf(it.at, it.of, it.name) }.orEmpty()
        "failed" -> r.step?.let { "At ${it.name}" }.orEmpty()
        "stopped" -> "Out of Cloud time"
        else -> "No base yet"
    }

    /** The whole row line: "Ready · Built 3 Dec · 6 min". */
    fun rowSummary(r: CloudProjectRow) = listOfNotNull(word(r.state), rowLine(r)).filter { it.isNotEmpty() }.joinToString(" · ")

    enum class Tone { Echo, Bad, Plain }

    private val echo = Regex("""^\s*>""")
    private val bad = Regex("""^\s*(✗|×|✕|✖|FAIL\b|ERR!|error\b|Error:)""")

    /** How a log line is drawn: a command echo steps back, a failure is red. */
    fun tone(line: String) = when {
        echo.containsMatchIn(line) -> Tone.Echo
        bad.containsMatchIn(line) -> Tone.Bad
        else -> Tone.Plain
    }

    val parts = mapOf("env" to "Environment variables", "runtime" to "Runtime", "install" to "Install", "apps" to "Apps")

    /** The line for an edited part Detect again leaves as it is. */
    fun kept(part: String): String {
        val label = parts[part] ?: part
        return if (part == "env" || part == "apps") "$label were edited, so they stay." else "$label was edited, so it stays."
    }

    fun detectTitle(offer: CloudDetected?): String {
        val n = offer?.changes?.size ?: return "Detect again"
        return if (n == 0) "Nothing changed" else "Detect again found $n ${if (n == 1) "change" else "changes"}"
    }

    /** One part's change as the lines Detect again lists: a version moved, an app added, a command. */
    fun changeLines(c: CloudChange): List<String> {
        fun objects(j: JsonElement?) = (j as? JsonArray)?.mapNotNull { it as? JsonObject }.orEmpty()
        fun JsonObject.text(k: String) = this[k].str.orEmpty()
        return when (c.part) {
            "runtime" -> {
                val from = objects(c.from)
                val to = objects(c.to)
                val out = mutableListOf<String>()
                for (t in to) {
                    val name = tool(t.text("tool"))
                    val was = from.firstOrNull { it.text("tool") == t.text("tool") }
                    if (was == null) out += listOf("New: $name", t.text("version")).filter { it.isNotEmpty() }.joinToString(" ")
                    else if (was.text("version") != t.text("version")) out += "$name ${version(was.text("version"))} → ${version(t.text("version"))}"
                }
                for (f in from) if (to.none { it.text("tool") == f.text("tool") }) out += "No longer found: ${tool(f.text("tool"))}"
                out
            }
            "apps" -> {
                val from = objects(c.from)
                val to = objects(c.to)
                val out = mutableListOf<String>()
                for (a in to) {
                    val was = from.firstOrNull { it.text("name") == a.text("name") }
                    if (was == null) { out += "New app: ${a.text("name")}"; continue }
                    for ((field, label) in listOf("build" to "Build", "test" to "Test")) {
                        if (was.text(field) != a.text(field)) out += "${a.text("name")}'s $label command: ${a.text(field).ifEmpty { "none" }}"
                    }
                }
                for (f in from) if (to.none { it.text("name") == f.text("name") }) out += "No longer found: ${f.text("name")}"
                out
            }
            "install" -> listOf(c.to.str?.ifEmpty { null } ?: "none")
            "env" -> {
                fun names(j: JsonElement?) = (j as? JsonArray)?.mapNotNull { it.str }.orEmpty()
                val from = names(c.from)
                val to = names(c.to)
                val added = to - from.toSet()
                val removed = from - to.toSet()
                listOfNotNull(
                    added.takeIf { it.isNotEmpty() }?.let { "New: " + it.joinToString(", ") },
                    removed.takeIf { it.isNotEmpty() }?.let { "No longer listed: " + it.joinToString(", ") },
                )
            }
            else -> emptyList()
        }
    }

    /** An Activity row's words: who, by first name, and what. */
    fun activity(a: CloudActivity): String {
        val who = a.who?.name?.split(" ")?.firstOrNull()?.ifEmpty { null } ?: "Someone"
        val verb = when (a.action) { "reveal" -> "revealed"; "set" -> "saved"; else -> "removed" }
        return "$who $verb ${a.names.joinToString(", ")}"
    }

    private val envName = Regex("^[A-Za-z_][A-Za-z0-9_]{0,127}$")

    /** The site's own rule for a variable's name, so a bad one is said before a save. */
    fun envNameOk(name: String) = envName.matches(name)

    fun readOnly(repo: String) = "Only someone who can push to $repo can change its setup, build its base or see its values."

    fun noticeTitle(repo: String) = "$repo has no base yet."

    /**
     * Where Set up goes, or null where no notice is due: a Cloud task of the repo would start bare in every
     * org that could run it. `org`, where New task knows who pays, picks that org alone.
     */
    fun baseNotice(answer: CloudRepoProjects, org: String?): BaseNoticeTarget? {
        val orgs = if (org != null) answer.orgs.filter { it.id == org } else answer.orgs
        if (orgs.isEmpty() || orgs.any { it.project?.hasBase == true }) return null
        val pick = orgs.firstOrNull { it.project != null } ?: orgs[0]
        return BaseNoticeTarget(pick.id, pick.project?.id)
    }

    private const val SKIPPED = "baseNoticeSkipped"

    /** Don't ask for this project: the notice stays away for `repo` on this phone. */
    fun skip(prefs: SharedPreferences, repo: String) {
        prefs.edit().putStringSet(SKIPPED, prefs.getStringSet(SKIPPED, emptySet()).orEmpty() + repo.lowercase()).apply()
    }

    fun skipped(prefs: SharedPreferences, repo: String) = repo.lowercase() in prefs.getStringSet(SKIPPED, emptySet()).orEmpty()
}

/** The repo and payer whose decision the sheet can display or act on. */
data class BaseNoticeScope(val server: String, val repo: String, val org: String?)

/** Reads the decision and opens its settings without starting a build. */
object BaseNotice {
    suspend fun read(store: Store, scope: BaseNoticeScope): CloudRepoProjects? = try {
        decodeOrNull(store.call(scope.server, "cloud_repo_projects", jsonOf("repo" to scope.repo, "checkPush" to true)))
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (_: Exception) {
        null
    }

    suspend fun open(store: Store, scope: BaseNoticeScope, target: BaseNoticeTarget): CloudProjectRef {
        target.project?.let { return CloudProjectRef(scope.server, target.org, it, scope.repo) }
        val got = decodeOrNull<CloudProjectAnswer>(store.call(scope.server, "cloud_project_add",
            jsonOf("org" to target.org, "repo" to scope.repo), 90_000))
            ?: error("The server didn't return a project.")
        return CloudProjectRef(scope.server, target.org, got.project.id, got.project.repo)
    }
}

// MARK: Pieces

@Composable
private fun big() = LocalDensity.current.fontScale >= 1.6f

/** The boards' cube: a repo set up on Cloud, the desktop's own path. */
@Composable
private fun Cube(side: Dp = 24.dp, tint: Color = Wain.secondary) {
    Canvas(Modifier.size(side)) {
        val u = size.width / 24f
        val path = Path().apply {
            moveTo(12 * u, 3 * u); lineTo(20 * u, 7.5f * u); lineTo(20 * u, 16.5f * u); lineTo(12 * u, 21 * u); lineTo(4 * u, 16.5f * u); lineTo(4 * u, 7.5f * u); close()
            moveTo(4 * u, 7.5f * u); lineTo(12 * u, 12 * u); lineTo(20 * u, 7.5f * u)
            moveTo(12 * u, 12 * u); lineTo(12 * u, 21 * u)
        }
        drawPath(path, tint, style = Stroke(1.8f * u, cap = StrokeCap.Round, join = StrokeJoin.Round))
    }
}

/** Detect again's mark: rays around a point, as the board draws it. */
@Composable
private fun Rays(side: Dp = 24.dp) {
    val tint = Wain.text
    Canvas(Modifier.size(side)) {
        val c = size.width / 2
        for (i in 0 until 8) {
            val a = Math.toRadians(i * 45.0)
            val (dx, dy) = Math.cos(a).toFloat() to Math.sin(a).toFloat()
            drawLine(tint, Offset(c + dx * c * 0.35f, c + dy * c * 0.35f), Offset(c + dx * c * 0.8f, c + dy * c * 0.8f), strokeWidth = size.width / 12, cap = StrokeCap.Round)
        }
    }
}

@Composable
private fun Spinner(side: Dp = 12.dp) = CircularProgressIndicator(Modifier.size(side), color = Wain.text, trackColor = Wain.hairline, strokeWidth = 2.dp)

/** The mark before a project's state, in a row or on its base card. */
@Composable
private fun StateMark(state: String) {
    when (state) {
        "ready" -> Box(Modifier.size(7.dp).clip(CircleShape).background(Wain.add))
        "out_of_date" -> Box(Modifier.size(7.dp).clip(CircleShape).background(Wain.mark))
        "building" -> Spinner()
        "failed" -> Icon(Icons.Filled.Close, null, Modifier.size(14.dp), tint = Wain.destructive)
        "stopped" -> Icon(Icons.Filled.Pause, null, Modifier.size(14.dp), tint = Wain.destructive)
        else -> Box(Modifier.size(7.dp).clip(CircleShape).background(Wain.dim))
    }
}

/** "Detected": a part still as Wain read it from the repo. */
@Composable
private fun DetectedChip() {
    Text("Detected", Modifier.border(1.dp, Wain.outline, RoundedCornerShape(6.dp)).padding(horizontal = 6.dp, vertical = 1.dp),
        style = Wain.Font.footnote.copy(fontSize = 12.sp, lineHeight = 16.sp, color = Wain.secondary))
}

/** The outlined pill inside a row: Rebuild, Cancel, Set up. */
@Composable
private fun OutlinePill(label: String, enabled: Boolean = true, wide: Boolean = false, onClick: () -> Unit) {
    Box(
        Modifier.then(if (wide) Modifier.fillMaxWidth() else Modifier).heightIn(min = 40.dp).clip(CircleShape).border(1.dp, Wain.outline, CircleShape)
            .clickable(enabled = enabled, onClick = onClick).alpha(if (enabled) 1f else 0.38f).padding(horizontal = 16.dp, vertical = 9.dp),
        contentAlignment = Alignment.Center,
    ) { Text(label, style = Wain.Font.subhead.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium)) }
}

@Composable
private fun Heading(text: String, mark: (@Composable () -> Unit)? = null) {
    Row(Modifier.padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(text, style = Wain.Font.footnote.copy(color = Wain.secondary))
        mark?.invoke()
    }
}

@Composable
private fun ProjectNote(text: String, tone: Color = Wain.tertiary) =
    Text(text, Modifier.padding(horizontal = 4.dp), style = Wain.Font.footnote.copy(color = tone))

@Composable
private fun Loading() = Box(Modifier.fillMaxWidth().heightIn(min = 52.dp), contentAlignment = Alignment.Center) {
    CircularProgressIndicator(Modifier.size(20.dp), color = Wain.secondary, strokeWidth = 2.dp)
}

/** A full-width row's action: a mark, a label. */
@Composable
private fun ActionRow(label: String, enabled: Boolean = true, lead: @Composable () -> Unit, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(enabled = enabled, onClick = onClick).alpha(if (enabled) 1f else 0.38f)
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Box(Modifier.size(24.dp), contentAlignment = Alignment.Center) { lead() }
        Text(label, style = Wain.Font.body)
    }
}

// MARK: The Projects card

/** Settings › Cloud's Projects card: each of the org's projects with its base's state, and Add project. Every 3s while a build runs. */
@Composable
fun CloudProjectsGroup(server: String, org: CloudOrg, open: (CloudProjectRef) -> Unit, add: () -> Unit) {
    val store = LocalStore.current
    var rows by remember(org.id) { mutableStateOf<List<CloudProjectRow>?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(server, org.id) {
        while (true) {
            runCatching { decodeOrNull<CloudProjectRows>(store.call(server, "cloud_projects", jsonOf("org" to org.id)))?.projects.orEmpty() }
                .onSuccess { rows = it; error = null }
                .onFailure { error = sentence(it.message ?: "Couldn't read the projects") }
            delay(if (rows?.any { it.state == "building" } == true) 3_000 else 60_000)
        }
    }
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Heading("Projects")
        val list = rows
        if (list != null) RowGroup {
            for (row in list) {
                ProjectRow(row) { open(CloudProjectRef(server, org.id, row.id, row.repo)) }
                RowDivider(0.dp)
            }
            ActionRow("Add project", lead = { Icon(Icons.Filled.Add, null, Modifier.size(24.dp), tint = Wain.text) }, onClick = add)
        } else if (error == null) Loading()
        ProjectNote(ProjectText.NOTE)
        error?.let { ProjectNote(it, Wain.destructive) }
    }
}

@Composable
private fun ProjectRow(row: CloudProjectRow, onClick: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 64.dp).clickable(onClick = onClick).padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Cube(if (big()) 32.dp else 24.dp)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(row.repo, style = Wain.Font.body)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                StateMark(row.state)
                Text(ProjectText.rowSummary(row), style = Wain.Font.footnote.copy(color = Wain.tertiary))
            }
        }
    }
}

// MARK: Add project

/** The org's connected repos, those already added marked Added. Picking one reads it from GitHub, then opens its setup. */
@Composable
fun AddCloudProject(server: String, org: CloudOrg, back: () -> Unit, done: (CloudProjectRef) -> Unit) {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    var owners by remember { mutableStateOf<List<String>?>(null) }
    var repos by remember { mutableStateOf<List<String>?>(null) }
    var added by remember { mutableStateOf<Set<String>>(emptySet()) }
    var busy by remember { mutableStateOf<String?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(server, org.id) {
        runCatching {
            added = decodeOrNull<CloudProjectRows>(store.call(server, "cloud_projects", jsonOf("org" to org.id)))?.projects.orEmpty().map { it.repo.lowercase() }.toSet()
            val connected = decodeOrNull<GitHubCard>(store.call(server, "cloud_github", jsonOf("org" to org.id)))?.owners.orEmpty().filter { it.connected }
            val all = connected.flatMap { o ->
                decodeOrNull<GitHubRepos>(store.call(server, "cloud_github_repos", jsonOf("org" to org.id, "owner" to o.id)))?.repos.orEmpty().map { it.fullName }
            }.sortedBy { it.lowercase() }
            owners = connected.map { it.login }
            repos = all.filter { it.lowercase() in added } + all.filter { it.lowercase() !in added }
        }.onFailure { error = sentence(it.message ?: "Couldn't read GitHub") }
    }
    SettingsPage("Add project", back) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            val o = owners
            ProjectNote(when {
                o == null -> "Reading GitHub…"
                o.isEmpty() -> "${org.name} has no GitHub connected yet. Connect GitHub on the Cloud page first."
                else -> "Repos ${org.name} reaches through ${o.joinToString(" and ")} on GitHub."
            }, Wain.secondary)
            val list = repos
            if (list != null && list.isNotEmpty()) RowGroup {
                list.forEachIndexed { i, repo ->
                    if (i > 0) RowDivider(0.dp)
                    val isAdded = repo.lowercase() in added
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(enabled = !isAdded && busy == null) {
                            busy = repo
                            error = null
                            scope.launch {
                                runCatching { decodeOrNull<CloudProjectAnswer>(store.call(server, "cloud_project_add", jsonOf("org" to org.id, "repo" to repo), 90_000)) }
                                    .onSuccess { got -> got?.let { done(CloudProjectRef(server, org.id, it.project.id, it.project.repo)) } }
                                    .onFailure { error = sentence(it.message ?: "Couldn't add $repo") }
                                busy = null
                            }
                        }.padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp),
                    ) {
                        Cube()
                        Text(repo, Modifier.weight(1f), style = Wain.Font.body.copy(color = if (isAdded) Wain.tertiary else Wain.text))
                        when {
                            busy == repo -> CircularProgressIndicator(Modifier.size(18.dp), color = Wain.secondary, strokeWidth = 2.dp)
                            isAdded -> Text("Added", style = Wain.Font.footnote.copy(color = Wain.tertiary))
                        }
                    }
                }
            } else if (list == null && error == null) Loading()
            error?.let { ProjectNote(it, Wain.destructive) }
        }
    }
}

// MARK: The setup page

/** Saves started and saves not yet answered: an answer from before the newest edit would take it off the page. The desktop's rule. */
private class SaveQueue {
    var edits = 0
    var queued = 0
    var last: Job? = null
}

/**
 * One project: its base, then the setup's four parts down the page (Ismat's H1), then Activity. A reader who
 * can't push to the repo sees it all with no edit controls, no Build and no eye.
 */
@Composable
fun CloudProjectSetup(ref: CloudProjectRef, back: () -> Unit) {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    var project by remember(ref) { mutableStateOf<CloudProject?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    val revealed = remember(ref) { mutableStateMapOf<String, String>() }
    var editing by remember { mutableStateOf<String?>(null) }
    var adding by remember { mutableStateOf(false) }
    var detecting by remember { mutableStateOf(false) }
    var removing by remember { mutableStateOf(false) }
    val queue = remember(ref) { SaveQueue() }
    val canEdit = project?.canEdit != false
    val args = arrayOf("org" to ref.org, "id" to ref.id)

    suspend fun load() {
        val at = queue.edits
        // A read sent while a save was in flight can come back after it, holding the old setup.
        val during = queue.queued
        runCatching { decodeOrNull<CloudProjectAnswer>(store.call(ref.server, "cloud_project", jsonOf(*args))) }
            .onSuccess { got -> if (got != null && during == 0 && queue.queued == 0 && queue.edits == at) { project = got.project; error = null } }
            .onFailure { error = sentence(it.message ?: "Couldn't read the project") }
    }

    /** One change the site answers with the project as it now stands, drawn unless a newer edit is on its way. */
    suspend fun act(cmd: String, extra: Map<String, Any?> = emptyMap(), stale: () -> Boolean = { false }): Boolean {
        busy = true
        error = null
        return runCatching { decodeOrNull<CloudProjectAnswer>(store.call(ref.server, cmd, jsonOf(*args, *extra.toList().toTypedArray()), 90_000)) }
            .onSuccess { got -> if (got != null && !stale()) project = got.project }
            .onFailure { error = sentence(it.message ?: "Couldn't save") }
            .also { busy = false }
            .isSuccess
    }

    /** A save replaces each part whole, so it lands on the page at once and runs after the one before. */
    fun save(changes: Map<String, Any?>, show: (CloudProject) -> CloudProject, after: (Boolean) -> Unit = {}) {
        project = project?.let(show)
        queue.edits++
        queue.queued++
        val before = queue.last
        queue.last = scope.launch {
            before?.join()
            val ok = act("cloud_project_save", mapOf("changes" to changes)) { queue.queued > 1 }
            queue.queued--
            if (!ok && queue.queued == 0) load()
            after(ok)
        }
    }

    fun saveEnv(name: String, value: String?) {
        val p = project ?: return
        val env = p.env.filter { it.name != name }.map { mapOf("name" to it.name) } +
            listOfNotNull(value?.let { mapOf("name" to name, "value" to it) })
        val names = if (value == null) p.env.map { it.name } - name else (p.env.map { it.name } + name).distinct()
        save(mapOf("env" to env), { it.copy(env = names.map(::CloudEnv)) }) { ok ->
            if (ok) { revealed.remove(name); editing = null; adding = false }
        }
    }

    LaunchedEffect(ref, project?.state == "building") {
        load()
        while (project?.state == "building") {
            delay(2_000)
            load()
        }
    }

    LaunchedEffect(ref, project?.canEdit == false && project?.state != "building") {
        while (project?.canEdit == false && project?.state != "building") {
            delay(60_000)
            load()
        }
    }

    SettingsPage(project?.repo ?: ref.repo, back) {
        val p = project
        if (p == null) {
            error?.let { ProjectNote(it, Wain.destructive) } ?: Loading()
            return@SettingsPage
        }
        if (!canEdit) Column(Modifier.semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite },
            verticalArrangement = Arrangement.spacedBy(4.dp)) {
            ProjectNote(ProjectText.readOnly(p.repo), Wain.secondary)
            ProjectNote(ProjectText.ASK_MAINTAINER, Wain.secondary)
        }
        error?.let { ProjectNote(it, Wain.destructive) }
        BaseGroup(p, canEdit, busy,
            build = {
                scope.launch {
                    queue.last?.join()
                    if (!act("cloud_project_build", stale = { queue.queued > 0 })) {
                        val failure = error
                        load()
                        if (project?.canEdit != false) error = failure
                    }
                }
            },
            cancel = { scope.launch { act("cloud_project_cancel") } },
            detect = { detecting = true })
        EnvGroup(p, canEdit, revealed,
            edit = { editing = it },
            add = { adding = true },
            reveal = { name ->
                if (revealed.remove(name) == null) scope.launch {
                    runCatching { store.call(ref.server, "cloud_project_reveal", jsonOf(*args, "name" to name))["value"].str }
                        .onSuccess { v -> revealed[name] = v.orEmpty(); load() }
                        .onFailure { error = sentence(it.message ?: "Couldn't show $name") }
                }
            })
        RuntimeGroup(p, canEdit) { tool, v ->
            val next = p.runtime.map { if (it.tool == tool) it.copy(version = v) else it }
            save(mapOf("runtime" to next.map { mapOf("tool" to it.tool, "version" to it.version) }), { it.copy(runtime = next) })
        }
        InstallGroup(p, canEdit) { next -> save(mapOf("install" to next), { it.copy(install = next) }) }
        AppsGroup(p, canEdit) { next ->
            save(mapOf("apps" to next.map { mapOf("name" to it.name, "path" to it.path, "build" to it.build, "test" to it.test, "enabled" to it.enabled) }),
                { it.copy(apps = next) })
        }
        if (p.activity.isNotEmpty()) ActivityGroup(p.activity)
        if (canEdit) RowGroup {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable { removing = true }.padding(horizontal = 16.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                Icon(Icons.Outlined.Delete, null, Modifier.size(24.dp), tint = Wain.destructive)
                Text("Remove project", style = Wain.Font.body.copy(color = Wain.destructive))
            }
        }
    }

    if (editing != null || adding) EnvSheet(
        name = editing, taken = project?.env?.map { it.name }.orEmpty(), shown = editing?.let { revealed[it] },
        dismiss = { editing = null; adding = false },
        save = { name, value -> saveEnv(name, value) },
    )
    if (detecting) DetectDialog(ref, { detecting = false }) { next -> detecting = false; project = next }
    if (removing) AlertDialog(
        onDismissRequest = { removing = false },
        containerColor = Wain.well,
        title = { Text("Remove ${project?.repo ?: ref.repo} from Cloud projects?", style = Wain.Font.body.copy(fontSize = 24.sp, lineHeight = 32.sp)) },
        text = { Text(ProjectText.REMOVE, style = Wain.Font.subhead.copy(color = Wain.secondary, fontSize = 14.sp)) },
        confirmButton = {
            TextButton({
                removing = false
                scope.launch {
                    runCatching { store.call(ref.server, "cloud_project_remove", jsonOf(*args), 90_000) }
                        .onSuccess { back() }
                        .onFailure { error = sentence(it.message ?: "Couldn't remove the project") }
                }
            }) { Text("Remove", style = Wain.Font.subhead.copy(color = Wain.destructive, fontSize = 14.sp, fontWeight = FontWeight.Medium)) }
        },
        dismissButton = { TextButton({ removing = false }) { Text("Cancel", style = Wain.Font.subhead.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium)) } },
    )
}

@Composable
private fun BaseGroup(p: CloudProject, canEdit: Boolean, busy: Boolean, build: () -> Unit, cancel: () -> Unit, detect: () -> Unit) {
    val b = p.build
    val live = p.state == "building"
    val showSteps = b != null && (live || p.state == "failed" || p.state == "stopped")
    val red = p.state == "failed" || p.state == "stopped"
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Heading("Base")
        RowGroup {
            val words: @Composable () -> Unit = {
                Column(Modifier.semantics(mergeDescendants = true) {}, verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        StateMark(p.state)
                        Text(ProjectText.stateTitle(p), style = Wain.Font.body.copy(color = if (red) Wain.destructive else Wain.text))
                    }
                    Text(ProjectText.baseLine(p), style = Wain.Font.footnote.copy(color = Wain.tertiary))
                }
            }
            val button: @Composable (Boolean) -> Unit = { wide ->
                when {
                    live -> OutlinePill("Cancel", !busy, wide, cancel)
                    canEdit -> OutlinePill(if (p.state == "not_built") "Build base" else "Rebuild", !busy, wide, build)
                }
            }
            val pad = Modifier.fillMaxWidth().heightIn(min = 64.dp).padding(start = 16.dp, end = 16.dp, top = 10.dp, bottom = 10.dp)
            if (big()) Column(pad, verticalArrangement = Arrangement.spacedBy(12.dp)) { words(); button(true) }
            else Row(pad, verticalAlignment = Alignment.CenterVertically) { Box(Modifier.weight(1f)) { words() }; button(false) }
            if (canEdit && p.state == "not_built") {
                Text(ProjectText.NOTICE_LINE, Modifier.padding(start = 16.dp, end = 16.dp, bottom = 12.dp),
                    style = Wain.Font.footnote.copy(color = Wain.secondary))
            }
            if (showSteps && b != null) {
                RowDivider(0.dp)
                Column(Modifier.padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    b.steps.forEachIndexed { i, step -> StepLine(step, running(b, i)) }
                }
                val log = b.at?.let { b.steps.getOrNull(it) }?.log?.takeIf { (live || p.state == "failed") && it.isNotEmpty() }
                if (log != null) BuildLog(log, live)
            }
            if (canEdit && !live) {
                RowDivider(0.dp)
                ActionRow("Detect again", lead = { Rays() }, onClick = detect)
            }
        }
    }
}

/** The running step's time, as the desktop counts it: the build's age less the steps before it. */
private fun running(b: CloudBuild, i: Int): Double? {
    val step = b.steps[i]
    val started = ProjectText.instant(b.startedAt)
    if (step.state != "running" || started == null) return step.ms
    val before = b.steps.take(i).sumOf { it.ms ?: 0.0 }
    return maxOf(0.0, (Instant.now().toEpochMilli() - started.toEpochMilli()) - before)
}

@Composable
private fun StepLine(step: CloudBuildStep, ms: Double?) {
    val strong = step.state in setOf("running", "failed", "stopped")
    val word = mapOf("done" to "done", "running" to "running", "failed" to "failed", "stopped" to "stopped")[step.state] ?: "waiting"
    Row(
        Modifier.fillMaxWidth().semantics(mergeDescendants = true) {
            contentDescription = listOfNotNull(step.name, word, ms?.let(ProjectText::stepTime)).joinToString(", ")
        },
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Box(Modifier.size(16.dp), contentAlignment = Alignment.Center) {
            when (step.state) {
                "done" -> Icon(Icons.Filled.Check, null, Modifier.size(16.dp), tint = Wain.add)
                "running" -> Spinner(14.dp)
                "failed" -> Icon(Icons.Filled.Close, null, Modifier.size(16.dp), tint = Wain.destructive)
                "stopped" -> Icon(Icons.Filled.Pause, null, Modifier.size(16.dp), tint = Wain.destructive)
                else -> Box(Modifier.size(10.dp).border(1.5.dp, Wain.hairline, CircleShape))
            }
        }
        Text(step.name, Modifier.weight(1f), style = Wain.Font.subhead.copy(
            fontWeight = if (strong) FontWeight.SemiBold else FontWeight.Normal,
            color = when {
                step.state == "failed" -> Wain.destructive
                strong -> Wain.text
                step.state == "done" -> Wain.secondary
                else -> Wain.tertiary
            },
        ))
        ms?.let { Text(ProjectText.stepTime(it), style = Wain.Font.footnote.copy(color = Wain.tertiary, fontFeatureSettings = "tnum")) }
    }
}

/** A step's newest lines. They wrap, so nothing is cut off at 200%. */
@Composable
private fun BuildLog(lines: List<String>, live: Boolean) {
    val echoTone = Wain.tertiary
    val badTone = Wain.destructive
    val text = buildAnnotatedString {
        lines.forEachIndexed { i, line ->
            if (i > 0) append("\n")
            val tone = when (ProjectText.tone(line)) { ProjectText.Tone.Echo -> echoTone; ProjectText.Tone.Bad -> badTone; ProjectText.Tone.Plain -> Color.Unspecified }
            withStyle(SpanStyle(color = tone)) { append(line) }
            if (live && i == lines.lastIndex) append("▌")
        }
    }
    Text(
        text,
        Modifier.padding(start = 12.dp, end = 12.dp, bottom = 16.dp).fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.md)).background(Wain.card)
            .padding(horizontal = 12.dp, vertical = 10.dp).semantics { contentDescription = "Log" },
        style = Wain.Font.code.copy(fontSize = 11.sp, lineHeight = 18.sp),
    )
}

@Composable
private fun EnvGroup(p: CloudProject, canEdit: Boolean, revealed: Map<String, String>, edit: (String) -> Unit, add: () -> Unit, reveal: (String) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Heading("Environment variables")
        RowGroup {
            p.env.forEachIndexed { i, e ->
                if (i > 0) RowDivider(0.dp)
                val value = revealed[e.name]
                Row(Modifier.fillMaxWidth().heightIn(min = 68.dp).clickable(enabled = canEdit) { edit(e.name) }.padding(start = 16.dp, end = 4.dp),
                    verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f).padding(vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(e.name, style = Wain.Font.code.copy(fontSize = 14.sp, lineHeight = 20.sp))
                        if (value != null) Text(value.ifEmpty { "Empty" }, style = Wain.Font.code.copy(color = if (value.isEmpty()) Wain.tertiary else Wain.secondary))
                        else Text("••••••••••••••••", Modifier.semantics { contentDescription = "Hidden" },
                            style = Wain.Font.footnote.copy(color = Wain.tertiary, letterSpacing = 1.3.sp, fontSize = 10.sp))
                    }
                    if (canEdit) IconButton({ reveal(e.name) }) {
                        Icon(if (value == null) Icons.Outlined.Visibility else Icons.Outlined.VisibilityOff,
                            if (value == null) "Show value of ${e.name}" else "Hide value of ${e.name}", tint = Wain.secondary)
                    }
                }
            }
            if (canEdit) {
                if (p.env.isNotEmpty()) RowDivider(0.dp)
                ActionRow("Add variable", lead = { Icon(Icons.Filled.Add, null, Modifier.size(24.dp), tint = Wain.text) }, onClick = add)
            } else if (p.env.isEmpty()) {
                Text("No variables", Modifier.padding(16.dp), style = Wain.Font.body.copy(color = Wain.tertiary))
            }
        }
        ProjectNote(ProjectText.ENV_NOTE)
    }
}

@Composable
private fun RuntimeGroup(p: CloudProject, canEdit: Boolean, pick: (String, String) -> Unit) {
    val marked = "runtime" in p.detected
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Heading("Runtime")
        RowGroup {
            if (p.runtime.isEmpty()) Text(ProjectText.NO_RUNTIME, Modifier.padding(16.dp), style = Wain.Font.body.copy(color = Wain.tertiary))
            p.runtime.forEachIndexed { i, r ->
                if (i > 0) RowDivider(0.dp)
                var open by remember { mutableStateOf(false) }
                val label = ProjectText.tool(r.tool)
                Box {
                    val row = Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(enabled = canEdit) { open = true }
                        .semantics(mergeDescendants = true) { stateDescription = ProjectText.version(r.version) }
                        .padding(horizontal = 16.dp, vertical = 12.dp)
                    if (big()) Row(row, verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(label, style = Wain.Font.body)
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Text(ProjectText.version(r.version), style = Wain.Font.body.copy(color = Wain.secondary))
                                if (marked) DetectedChip()
                            }
                        }
                        if (canEdit) Icon(Icons.Filled.ExpandMore, null, Modifier.size(20.dp), tint = Wain.secondary)
                    } else Row(row, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Text(label, style = Wain.Font.body)
                        if (marked) DetectedChip()
                        Spacer(Modifier.weight(1f))
                        Text(ProjectText.version(r.version), style = Wain.Font.body.copy(color = Wain.secondary))
                        if (canEdit) Icon(Icons.Filled.ExpandMore, null, Modifier.size(20.dp), tint = Wain.secondary)
                    }
                    DropdownMenu(open, { open = false }, containerColor = Wain.well, shape = RoundedCornerShape(12.dp)) {
                        for (v in ProjectText.versionChoices(r.tool, r.version)) DropdownMenuItem(
                            text = { Text(ProjectText.version(v), style = Wain.Font.body) },
                            onClick = { open = false; if (v != r.version) pick(r.tool, v) },
                            trailingIcon = if (v == r.version) ({ Icon(Icons.Filled.Check, "Chosen", Modifier.size(20.dp), tint = Wain.text) }) else null,
                        )
                    }
                }
            }
        }
    }
}

/** A command, drawn as mono text and edited in place, saved when the field is left. */
@Composable
private fun CommandField(text: String, canEdit: Boolean, placeholder: String, label: String, size: Int, tone: Color, multiline: Boolean, modifier: Modifier = Modifier, onSave: (String) -> Unit) {
    val style = Wain.Font.code.copy(fontSize = size.sp, lineHeight = (size + 9).sp, color = tone)
    if (!canEdit) {
        Text(text.ifEmpty { placeholder }, modifier, style = if (text.isEmpty()) Wain.Font.footnote.copy(color = Wain.tertiary) else style)
        return
    }
    var draft by remember(text) { mutableStateOf(text) }
    var focused by remember { mutableStateOf(false) }
    Box(modifier) {
        if (draft.isEmpty()) Text(placeholder, style = Wain.Font.footnote.copy(color = Wain.tertiary))
        BasicTextField(
            draft, { draft = it },
            Modifier.fillMaxWidth().semantics { contentDescription = label }.onFocusChanged { f ->
                if (focused && !f.isFocused && draft.trim() != text) onSave(draft.trim())
                focused = f.isFocused
            },
            textStyle = style,
            singleLine = !multiline,
            cursorBrush = SolidColor(Wain.text),
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
        )
    }
}

@Composable
private fun InstallGroup(p: CloudProject, canEdit: Boolean, save: (String) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Heading("Install", if ("install" in p.detected) ({ DetectedChip() }) else null)
        RowGroup {
            CommandField(p.install, canEdit, "No install command", "Install command", 13, Wain.text, true,
                Modifier.fillMaxWidth().padding(16.dp), save)
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun AppsGroup(p: CloudProject, canEdit: Boolean, save: (List<CloudApp>) -> Unit) {
    val marked = "apps" in p.detected
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Heading("Apps")
        RowGroup {
            if (p.apps.isEmpty()) Text(ProjectText.NO_APPS, Modifier.padding(16.dp), style = Wain.Font.body.copy(color = Wain.tertiary))
            p.apps.forEachIndexed { i, app ->
                if (i > 0) RowDivider(0.dp)
                fun change(edit: (CloudApp) -> CloudApp) = save(p.apps.map { if (it.name == app.name) edit(it) else it })
                Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 12.dp, bottom = 12.dp), verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.Center) {
                            Text(app.name, style = Wain.Font.body)
                            if (marked) DetectedChip()
                        }
                        for ((field, label) in listOf("build" to "Build", "test" to "Test")) Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(label, Modifier.widthIn(min = 34.dp), style = Wain.Font.footnote.copy(color = Wain.tertiary))
                            CommandField(if (field == "build") app.build else app.test, canEdit, "none", "${app.name}'s $field command", 11,
                                if (app.enabled) Wain.secondary else Wain.tertiary, false, Modifier.weight(1f)) { next ->
                                change { if (field == "build") it.copy(build = next) else it.copy(test = next) }
                            }
                        }
                    }
                    if (canEdit) Switch(
                        app.enabled, { on -> change { it.copy(enabled = on) } },
                        Modifier.semantics { contentDescription = "Build and test ${app.name}" },
                        colors = SwitchDefaults.colors(
                            checkedTrackColor = Wain.add, checkedThumbColor = Color.White, checkedBorderColor = Wain.add,
                            uncheckedTrackColor = Color.Transparent, uncheckedThumbColor = Wain.secondary, uncheckedBorderColor = Wain.secondary,
                        ),
                    ) else if (!app.enabled) Text("Off", style = Wain.Font.footnote.copy(color = Wain.tertiary))
                }
            }
        }
    }
}

@Composable
private fun ActivityGroup(list: List<CloudActivity>) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Heading("Activity")
        RowGroup {
            list.forEachIndexed { i, a ->
                if (i > 0) RowDivider(0.dp)
                Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp).semantics(mergeDescendants = true) {},
                    horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(ProjectText.activity(a), Modifier.weight(1f), style = Wain.Font.subhead)
                    Text(ProjectText.ago(a.at), style = Wain.Font.footnote.copy(color = Wain.tertiary))
                }
            }
        }
    }
}

// MARK: Editing a variable

/**
 * Edit variable, as "editing an env value" draws it: the name, the value pasted over the old one (hidden
 * until its eye is pressed), Delete, Cancel, Save. Add variable asks for the name too.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun EnvSheet(name: String?, taken: List<String>, shown: String?, dismiss: () -> Unit, save: (String, String?) -> Unit) {
    val adding = name == null
    var newName by remember { mutableStateOf("") }
    var value by remember { mutableStateOf(shown.orEmpty()) }
    var plain by remember { mutableStateOf(false) }
    var deleting by remember { mutableStateOf(false) }
    val bad = when {
        !adding || newName.isEmpty() -> null
        !ProjectText.envNameOk(newName) -> "$newName isn't a variable name."
        newName in taken -> "$newName is already here."
        else -> null
    }
    val canSave = if (adding) newName.isNotEmpty() && bad == null else value.isNotEmpty()
    val fieldColors = TextFieldDefaults.colors(
        focusedContainerColor = Wain.raised, unfocusedContainerColor = Wain.raised,
        focusedIndicatorColor = Wain.text, unfocusedIndicatorColor = Wain.secondary,
        focusedLabelColor = Wain.secondary, unfocusedLabelColor = Wain.secondary, cursorColor = Wain.text,
    )
    ModalBottomSheet(dismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Wain.card,
        shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)) {
        Column(Modifier.fillMaxWidth().imePadding().navigationBarsPadding().padding(horizontal = 16.dp).padding(bottom = 12.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Column(Modifier.padding(horizontal = 4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(name ?: "Add variable", style = if (adding) Wain.Font.title else Wain.Font.title.copy(fontFamily = FontFamily.Monospace, fontWeight = FontWeight.Normal))
                Text(ProjectText.ENV_NOTE, style = Wain.Font.subhead.copy(color = Wain.secondary))
            }
            if (adding) TextField(
                newName, { newName = it.replace(" ", "") }, Modifier.fillMaxWidth(), label = { Text("Name") }, singleLine = true,
                textStyle = Wain.Font.body.copy(fontFamily = FontFamily.Monospace),
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Characters, autoCorrectEnabled = false),
                colors = fieldColors, isError = bad != null,
                supportingText = bad?.let { { Text(it, color = Wain.destructive) } },
            )
            TextField(
                value, { value = it }, Modifier.fillMaxWidth(), label = { Text("Value") }, singleLine = true,
                textStyle = Wain.Font.body.copy(fontFamily = FontFamily.Monospace),
                visualTransformation = if (plain) VisualTransformation.None else PasswordVisualTransformation('•'),
                keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
                trailingIcon = {
                    IconButton({ plain = !plain }) {
                        Icon(if (plain) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility, if (plain) "Hide value" else "Show value", tint = Wain.secondary)
                    }
                },
                colors = fieldColors,
            )
            Row(verticalAlignment = Alignment.CenterVertically) {
                if (!adding) TextButton({ deleting = true }) {
                    Text("Delete", style = Wain.Font.subhead.copy(color = Wain.destructive, fontSize = 14.sp, fontWeight = FontWeight.Medium))
                }
                Spacer(Modifier.weight(1f))
                TextButton(dismiss) { Text("Cancel", style = Wain.Font.subhead.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium)) }
                Box(
                    Modifier.padding(start = 8.dp).heightIn(min = 40.dp).clip(CircleShape).background(Wain.primary.copy(alpha = if (canSave) 1f else 0.4f))
                        .clickable(enabled = canSave) { save(name ?: newName, value) }.padding(horizontal = 24.dp, vertical = 10.dp),
                    contentAlignment = Alignment.Center,
                ) { Text("Save", style = Wain.Font.subhead.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium, color = Wain.onPrimary)) }
            }
        }
    }
    if (deleting && name != null) AlertDialog(
        onDismissRequest = { deleting = false },
        containerColor = Wain.well,
        title = { Text("Delete $name?", style = Wain.Font.body.copy(fontSize = 24.sp, lineHeight = 32.sp)) },
        confirmButton = {
            TextButton({ deleting = false; save(name, null) }) {
                Text("Delete", style = Wain.Font.subhead.copy(color = Wain.destructive, fontSize = 14.sp, fontWeight = FontWeight.Medium))
            }
        },
        dismissButton = { TextButton({ deleting = false }) { Text("Cancel", style = Wain.Font.subhead.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium)) } },
    )
}

// MARK: Detect again

/** Reads the repo, then offers what changed in each part still marked Detected, each ticked to apply; an edited part is named and left. */
@Composable
private fun DetectDialog(ref: CloudProjectRef, dismiss: () -> Unit, applied: (CloudProject) -> Unit) {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    var offer by remember { mutableStateOf<CloudDetected?>(null) }
    val ticked = remember { mutableStateMapOf<String, Boolean>() }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(ref) {
        runCatching { decodeOrNull<CloudDetected>(store.call(ref.server, "cloud_project_detect", jsonOf("org" to ref.org, "id" to ref.id, "apply" to JsonNull), 90_000)) }
            .onSuccess { got -> offer = got; got?.changes?.forEach { ticked[it.part] = true } }
            .onFailure { error = sentence(it.message ?: "Couldn't read the repo") }
    }
    val o = offer
    val chosen = ticked.filterValues { it }.keys.sorted()
    AlertDialog(
        onDismissRequest = { if (!busy) dismiss() },
        containerColor = Wain.well,
        title = { Text(ProjectText.detectTitle(o), style = Wain.Font.body.copy(fontSize = 24.sp, lineHeight = 32.sp)) },
        text = {
            Column(Modifier.heightIn(max = 420.dp).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(when {
                    o == null -> "Reading ${ref.repo} on GitHub…"
                    o.changes.isEmpty() -> "The parts marked Detected already match the repo."
                    else -> "Only parts marked Detected change. Edited parts stay as they are."
                }, style = Wain.Font.subhead.copy(color = Wain.secondary, fontSize = 14.sp))
                o?.changes?.forEach { c ->
                    Row(Modifier.fillMaxWidth().clickable { ticked[c.part] = ticked[c.part] != true }, verticalAlignment = Alignment.Top) {
                        Checkbox(ticked[c.part] == true, { ticked[c.part] = it },
                            colors = CheckboxDefaults.colors(checkedColor = Wain.text, checkmarkColor = Wain.page, uncheckedColor = Wain.secondary))
                        Column(Modifier.padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(ProjectText.parts[c.part] ?: c.part, style = Wain.Font.footnote.copy(color = Wain.tertiary))
                            for (line in ProjectText.changeLines(c)) Text(line, style = Wain.Font.subhead)
                        }
                    }
                }
                o?.kept?.forEach { Text(ProjectText.kept(it), style = Wain.Font.subhead.copy(color = Wain.secondary, fontSize = 14.sp)) }
                error?.let { Text(it, style = Wain.Font.footnote.copy(color = Wain.destructive)) }
            }
        },
        confirmButton = {
            if (o != null && o.changes.isNotEmpty()) TextButton({
                busy = true
                scope.launch {
                    runCatching {
                        decodeOrNull<CloudDetected>(store.call(ref.server, "cloud_project_detect", jsonOf("org" to ref.org, "id" to ref.id, "apply" to chosen), 90_000))
                    }.onSuccess { got -> got?.let { applied(it.project) } }
                        .onFailure { error = sentence(it.message ?: "Couldn't apply"); busy = false }
                }
            }, enabled = !busy && chosen.isNotEmpty()) {
                Text("Apply ${chosen.size} ${if (chosen.size == 1) "change" else "changes"}", style = Wain.Font.subhead.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium))
            } else TextButton(dismiss) { Text("Done", style = Wain.Font.subhead.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium)) }
        },
        dismissButton = if (o != null && o.changes.isNotEmpty()) ({
            TextButton(dismiss, enabled = !busy) { Text("Cancel", style = Wain.Font.subhead.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium)) }
        }) else null,
    )
}

// MARK: New task's notice

/** The compact Cloud decision below the task's picks. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun BaseNoticeCard(repo: String, denied: Boolean, enabled: Boolean, setUp: () -> Unit, skip: () -> Unit, choose: () -> Unit) {
    val wide = big()
    val shape = RoundedCornerShape(Wain.Radius.lg)
    val body = Wain.Font.subhead.copy(fontSize = 15.sp, lineHeight = 20.sp)
    Column(
        Modifier.fillMaxWidth().clip(shape).background(Wain.card).border(1.dp, Wain.outline, shape).padding(14.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (denied) Icon(Icons.Outlined.Lock, null, Modifier.size(20.dp), tint = Wain.secondary) else Cube(20.dp)
            Text(if (denied) ProjectText.PUSH_TITLE else ProjectText.noticeTitle(repo), Modifier.semantics { heading() },
                style = Wain.Font.body.copy(fontSize = 16.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold))
        }
        Column(Modifier.padding(start = if (wide) 0.dp else 28.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            if (denied) {
                Text(ProjectText.PUSH_MESSAGE, style = body.copy(color = Wain.secondary))
                NoticeButton("Choose another project", enabled, choose, Modifier.fillMaxWidth(), filled = true)
            } else {
                Text(ProjectText.NOTICE_LINE, style = body)
                Text(ProjectText.OPTIONAL_BASE, style = body.copy(color = Wain.secondary))
                FlowRow(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    val width = if (wide) Modifier.fillMaxWidth() else Modifier
                    NoticeButton("Build base", enabled, setUp, width, hint = ProjectText.SETUP_HINT)
                    TextButton(skip, modifier = width.heightIn(min = 48.dp), enabled = enabled) {
                        Text("Don't ask for this project", style = Wain.Font.subhead.copy(color = Wain.secondary, fontWeight = FontWeight.Medium),
                            textAlign = TextAlign.Center)
                    }
                }
            }
        }
    }
}

@Composable
private fun NoticeButton(label: String, enabled: Boolean, action: () -> Unit, modifier: Modifier, filled: Boolean = false, hint: String? = null) {
    val surface = if (filled) Modifier.background(Wain.primary) else Modifier.border(1.dp, Wain.outline, CircleShape)
    Box(modifier.heightIn(min = 48.dp).clip(CircleShape).then(surface)
        .clickable(enabled = enabled, onClickLabel = hint, role = Role.Button, onClick = action)
        .padding(horizontal = 12.dp, vertical = 8.dp), contentAlignment = Alignment.Center) {
        Text(label, style = Wain.Font.subhead.copy(color = if (filled) Wain.onPrimary else Wain.text, fontWeight = FontWeight.Medium),
            textAlign = TextAlign.Center)
    }
}
