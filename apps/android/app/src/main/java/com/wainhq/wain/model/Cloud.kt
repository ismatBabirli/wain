package com.wainhq.wain.model

import kotlinx.serialization.Serializable
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import kotlin.math.max

// Wain Cloud tasks on the phone (#256): the machine menu's Cloud row, its sizes and who
// pays, a task's start in steps, and its machine's state. The phone holds no Wain account,
// so it asks the server that does (`cloud_state`, `place_cloud_task`, `cloud_machines`,
// `wake_cloud_machine`, and Settings → Cloud's `cloud_github`/`cloud_github_repos`), and
// reaches each task's machine through that server's relay, where `machines_shared` marks
// it `cloud`. iOS's CloudTask.swift, word for word.

@Serializable
data class CloudRefusal(val code: String, val message: String)

@Serializable
data class CloudSize(val id: String, val name: String)

@Serializable
data class CloudOrg(
    val id: String,
    val name: String,
    val plan: Plan? = null,
    val trial: Trial? = null,
    val leftCents: Double? = null,
    /** Sizes past the plan, with the line each shows ("Plus and up"). */
    val blocked: Map<String, String>? = null,
    val refused: CloudRefusal? = null,
    /** Whether the org's plan takes bots on Cloud (#258); none from a site without them. */
    val bots: Boolean? = null,
    /** The size its new bots start at. */
    val botSize: String? = null,
) {
    @Serializable
    data class Plan(val name: String)

    @Serializable
    data class Trial(val on: Boolean? = null)
}

/** The repo `cloud_state` was asked about: who may pay for it, and the one remembered. */
@Serializable
data class CloudRepoState(val slug: String, val orgIds: List<String>? = null, val payer: String? = null, val refused: CloudRefusal? = null)

@Serializable
data class CloudState(
    val signedIn: Boolean = false,
    val sizes: List<CloudSize>? = null,
    val defaultSize: String? = null,
    val lastSize: String? = null,
    val orgs: List<CloudOrg>? = null,
    val repo: CloudRepoState? = null,
)

/** One task's machine as `cloud_machines` lists it: never its address or token. */
@Serializable
data class CloudMachine(
    val id: String,
    val repo: String? = null,
    val size: String? = null,
    /** The provider's: `starting` while a start or wake is under way. */
    val state: String? = null,
    val phase: String = "",
    val pausedFor: String? = null,
    val seconds: Double? = null,
    val cents: Double? = null,
    val perHourCents: Double? = null,
    val org: Org? = null,
    val deletesAt: String? = null,
    val deletedAt: String? = null,
    val deletedFor: String? = null,
    /** Set on a bot's own machine (#258), never a task's. */
    val bot: Bot? = null,
) {
    @Serializable
    data class Org(val id: String, val name: String)

    @Serializable
    data class Bot(val name: String? = null, val line: CloudBotLine? = null)
}

/** The one line a bot's Cloud machine carries: `deletes`, `deleted`, or another of [CloudBots.lineKind]'s kinds. */
@Serializable
data class CloudBotLine(val kind: String, val text: String)

@Serializable
data class CloudStepEvent(val sessionId: String? = null, val step: String, val state: String, val message: String? = null)

@Serializable
data class PlacedCloudTask(val machine: String, val path: String)

/** The machine menu's Cloud row: its second line, whether it can be picked, and Connect GitHub. */
data class CloudRow(val line: String, val greyed: Boolean, val connect: Boolean, val org: CloudOrg?)

/** A saved task's deletion line, or a deleted one's. */
data class CloudNotice(val line: String, val deleted: Boolean)

/** The words every Cloud surface draws, kept apart from the screens so both phones agree. */
object CloudText {
    fun dollars(cents: Double): String = String.format(Locale.US, "$%.2f", max(0.0, cents) / 100)

    /** "Plus · $31.20 left", or "Free trial · $0.90 left" while the trial is all it has. */
    fun badge(org: CloudOrg): String {
        val plan = if (org.trial?.on == true) "Free trial" else org.plan?.name ?: "Free"
        return "$plan · ${dollars(org.leftCents ?: 0.0)} left"
    }

    /** A size by its name, else spelled from its id ("8cpu-16gb" → "8 vCPU · 16 GB"). */
    fun sizeName(id: String?, sizes: List<CloudSize> = emptyList()): String? {
        id ?: return null
        sizes.firstOrNull { it.id == id }?.let { return it.name }
        val m = Regex("^(\\d+)cpu-(\\d+)gb$").find(id) ?: return id
        return "${m.groupValues[1]} vCPU · ${m.groupValues[2]} GB"
    }

    /** Time awake: "40 s", "12 min", "2 h 10 min". */
    fun duration(seconds: Double): String {
        val s = max(0.0, seconds).toInt()
        if (s < 60) return "$s s"
        val m = s / 60
        if (m < 60) return "$m min"
        return if (m % 60 == 0) "${m / 60} h" else "${m / 60} h ${m % 60} min"
    }

    /** "31 Jan" from the site's ISO time, in the reader's own time zone. */
    fun day(iso: String?, zone: ZoneId = ZoneId.systemDefault()): String? {
        val at = iso?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: return null
        return DateTimeFormatter.ofPattern("d MMM", Locale.UK).format(at.atZone(zone))
    }

    /** The org that pays for the repo: the reader's pick, the server's remembered one, else the only one. */
    fun payer(s: CloudState, pick: String?): CloudOrg? {
        val orgs = s.orgs.orEmpty()
        val held = s.repo?.orgIds.orEmpty()
        for (id in listOfNotNull(pick, s.repo?.payer)) if (id in held) orgs.firstOrNull { it.id == id }?.let { return it }
        return if (held.size == 1) orgs.firstOrNull { it.id == held[0] } else null
    }

    /** Two of the reader's orgs hold the repo and none is picked or remembered: ask once. */
    fun asksPayer(s: CloudState, pick: String?): Boolean = s.repo?.orgIds.orEmpty().size > 1 && payer(s, pick) == null

    /**
     * The Cloud row for the repo asked about, or for the reader's first usable org before one is
     * picked. Null hides the row: signed out, or in no org at all.
     */
    fun row(s: CloudState?, pick: String?): CloudRow? {
        if (s == null || !s.signedIn) return null
        s.repo?.refused?.let { return CloudRow(it.message, greyed = true, connect = it.code == "no_org", org = null) }
        val orgs = s.orgs.orEmpty()
        val held = s.repo?.orgIds.orEmpty()
        val org = payer(s, pick) ?: orgs.firstOrNull { it.id in held && it.refused == null }
            ?: orgs.firstOrNull { it.id in held } ?: orgs.firstOrNull { it.refused == null } ?: orgs.firstOrNull() ?: return null
        org.refused?.let { return CloudRow(it.message, greyed = true, connect = false, org = org) }
        return CloudRow("${org.name} · ${dollars(org.leftCents ?: 0.0)} left", greyed = false, connect = false, org = org)
    }

    /** The header's state word. `local` is the phone's own: a wake or a start under way. */
    fun state(m: CloudMachine?, local: String? = null): String {
        local?.let { return it }
        m ?: return "Starting"
        return when (m.phase) {
            "awake" -> if (m.state == "starting") "Starting" else "Awake"
            "paused" -> if (m.pausedFor == "no_credit") "Paused: out of Cloud time" else "Paused"
            "saved" -> "Saved"
            "deleted" -> "Deleted"
            else -> m.phase.replaceFirstChar { it.uppercase() }
        }
    }

    /** Time awake and cost so far, counted on from the read while it runs: "Awake 2 h 10 min · $0.43". */
    fun spend(m: CloudMachine, readAtMs: Long, nowMs: Long): String {
        val running = m.phase == "awake" && m.state != "starting"
        val extra = if (running) max(0L, nowMs - readAtMs) / 1000.0 else 0.0
        val cents = (m.cents ?: 0.0) + (m.perHourCents ?: 0.0) * extra / 3600
        return "Awake ${duration((m.seconds ?: 0.0) + extra)} · ${dollars(cents)}"
    }

    /** A saved task's line once its org is inside the 7-day warning, or a deleted one's. */
    fun notice(m: CloudMachine?, zone: ZoneId = ZoneId.systemDefault()): CloudNotice? {
        // A bot's machine says it in the bot's own chat.
        if (m?.bot != null) return null
        val org = m?.org?.name ?: return null
        if (m.phase == "deleted" && m.deletedFor == "lapsed") day(m.deletedAt, zone)?.let {
            return CloudNotice("Deleted on $it: $org had no Cloud plan or credit for 30 days.", true)
        }
        if (m.phase != "deleted") day(m.deletesAt, zone)?.let {
            return CloudNotice("$org has no Cloud plan or credit. This task will be deleted on $it.", false)
        }
        return null
    }

    /** "two organizations": the number in words up to ten. */
    fun count(n: Int): String =
        listOf("zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten").getOrNull(n) ?: "$n"
}

/** One bot on Settings → Cloud's Bots card, as `cloud_org_bots` answers. `id` is its machine's. */
@Serializable
data class OrgBot(
    val id: String,
    val name: String,
    val avatar: com.wainhq.wain.wire.BotAvatar? = null,
    val size: String = "",
    val phase: String = "",
    val pausedFor: String? = null,
    val line: CloudBotLine? = null,
    val seconds: Double = 0.0,
    val cents: Double = 0.0,
    val mine: Boolean = false,
)

@Serializable
data class OrgBots(val defaultSize: String = "", val manage: Boolean = false, val since: String? = null, val bots: List<OrgBot> = emptyList())

/** A bot on its own Cloud machine (#258): the desktop's `cloudBots.ts`, word for word. */
object CloudBots {
    const val NEEDS_PLAN = "Bots on Cloud need Plus or Pro"
    const val NO_MACHINE = "No Cloud machine"

    /** Why an org can't pay for a bot on Cloud, or null where it can. */
    fun refusal(org: CloudOrg): String? = if (org.bots != true) NEEDS_PLAN else org.refused?.message

    /** Whether any Cloud choice is drawn for a bot: signed in, with sizes, on a site with bots on Cloud. */
    fun shown(s: CloudState?): Boolean = s != null && s.signedIn && !s.sizes.isNullOrEmpty() && s.orgs.orEmpty().any { it.bots != null }

    /** The org a new bot on Cloud bills by default: the first that can pay. */
    fun payer(s: CloudState): CloudOrg? = s.orgs.orEmpty().firstOrNull { refusal(it) == null }

    /** The org's size for bots where its plan takes it, else the default. */
    fun startSize(s: CloudState, org: CloudOrg): String {
        val size = org.botSize ?: s.defaultSize ?: s.sizes?.firstOrNull()?.id ?: "4cpu-8gb"
        return if (org.blocked?.containsKey(size) == true) s.defaultSize ?: size else size
    }

    /** Which of Wain Cloud's lines a chat notice is, by the site's own words; null draws it plain. */
    fun lineKind(text: String): String? = when {
        text.startsWith("Skipped: ") -> "skipped"
        text == "Waiting for a free Cloud machine" -> "waiting"
        "Cloud machine will be deleted on " in text -> "deletes"
        "Cloud machine was deleted on " in text -> "deleted"
        text.endsWith("Bots on Cloud need Plus or Pro.") || text.endsWith(" is out of Cloud time.") || text.startsWith("This bot's disk is full") -> "info"
        else -> null
    }

    /** A Bots card row's phase word, or null once its machine is gone. */
    fun phase(bot: OrgBot): String? =
        if (bot.phase == "deleted" || bot.line?.kind == "deleted") null else bot.phase.replaceFirstChar { it.uppercase() }

    /** "Awake · 4 vCPU · 8 GB", or No Cloud machine. */
    fun state(bot: OrgBot, sizes: List<CloudSize> = emptyList()): String =
        phase(bot)?.let { "$it · ${CloudText.sizeName(bot.size, sizes) ?: bot.size}" } ?: NO_MACHINE

    /** This month's hours and cost: "31 h · $3.10", whole hours only. */
    fun spend(bot: OrgBot): String = "${(bot.seconds / 3600).toInt()} h · ${CloudText.dollars(bot.cents)}"

    /** The card's month, from `since` alone: "December". */
    fun month(since: String?, zone: ZoneId = ZoneId.systemDefault()): String? {
        val at = since?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: return null
        return DateTimeFormatter.ofPattern("MMMM", Locale.UK).format(at.atZone(zone))
    }

    /** Only the deletion lines show under a Bots card row. */
    fun rowLine(bot: OrgBot): CloudBotLine? = bot.line?.takeIf { it.kind == "deletes" || it.kind == "deleted" }

    /** The bot chat header's line: No Cloud machine once it's gone, else "Cloud · Plorigo". */
    fun subtitle(m: CloudMachine?): String {
        if (m?.phase == "deleted" || m?.bot?.line?.kind == "deleted") return NO_MACHINE
        return listOfNotNull("Cloud", m?.org?.name).joinToString(" · ")
    }
}

/** One org's repos for the Project page, read through Settings → Cloud's GitHub card. */
data class CloudOrgRepos(val org: CloudOrg, val repos: List<String>)
