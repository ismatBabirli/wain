package com.wainhq.wain.model

import kotlinx.serialization.Serializable
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.TextStyle
import java.util.Locale
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.max
import kotlin.math.min

// Wain Cloud tasks on the phone (#256): the machine menu's Cloud row, its sizes and who
// pays, a task's start in steps, and its machine's state. The phone holds no Wain account,
// so it asks the server that does (`cloud_state`, `place_cloud_task`, `cloud_machines`,
// `wake_cloud_machine`, and Settings → Cloud's `cloud_github`/`cloud_github_repos`), and
// reaches each task's machine through that server's relay, where `machines_shared` marks
// it `cloud`. The reader's own Boat (#260) comes the same way, as `cloud_boat`. iOS's
// CloudTask.swift, word for word.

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
    /** At the 80% warning (#255): the machine menu's Cloud row says "80% used". */
    val low: Boolean? = null,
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
    /** The size last picked on the reader's own Boat (#260). */
    val lastBoatSize: String? = null,
    val orgs: List<CloudOrg>? = null,
    val repo: CloudRepoState? = null,
)

/**
 * `cloud_boat` (#260): the reader's own Boat account, null until one is connected, whether Sign in
 * with Boat and tasks on a Boat are set up on the site, and the Cloud terms in force with whether
 * the reader accepted them, their page and what changed in them. A site from before the terms
 * sends none.
 */
@Serializable
data class BoatState(
    val signIn: Boolean? = null,
    val available: Boolean? = null,
    val terms: Terms? = null,
    val boat: BoatAccount? = null,
) {
    @Serializable
    data class Terms(val version: String, val accepted: Boolean, val url: String? = null, val changes: String? = null)
}

@Serializable
data class BoatAccount(
    val way: String,
    val account: Account,
    /** Boat refused the key, or the sign-in ended: only connecting again helps. */
    val broken: Broken? = null,
    /** Boat didn't answer just now, which changes nothing on the connection. */
    val unreachable: Boolean? = null,
    /** Cloud's sizes Boat offers this account, or null where it didn't say. */
    val sizes: List<String>? = null,
    val tasks: List<BoatTask>? = null,
) {
    @Serializable
    data class Account(val id: String, val name: String)

    @Serializable
    data class Broken(val reason: String, val message: String)
}

/** A task with its machine on the reader's Boat, as Remove lists it. */
@Serializable
data class BoatTask(val id: String, val repo: String, val title: String? = null, val state: String)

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
    /** `boat` on the reader's own Boat account (#260), which bills it. */
    val host: String? = null,
    /** Set on a Boat machine while Wain can't use that Boat: removed, or its key or sign-in refused. */
    val unreachable: CloudRefusal? = null,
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

/** `cloud_agent_sign_ins` on a Cloud machine (#257): how each agent signs in there now. `way` is `key`, `machine` or null for neither. */
@Serializable
data class AgentSignIn(val harness: String, val way: String? = null, val signingIn: Boolean = false, val needed: Boolean = false)

/** `cloud_agent_sign_in`: the private terminal the login runs in and Claude's page, or no terminal where the agent is signed in already. */
@Serializable
data class SignInStarted(val terminal: TerminalInfo? = null, val url: String? = null)

/** `agent_sign_in`, never logged: how a login on the machine ended. */
@Serializable
data class SignInEnded(val harness: String, val state: String, val sessionId: String)

/** One provider on Settings → Cloud's Your accounts: its key by last four alone, and which way Cloud tasks sign its agent in. */
@Serializable
data class CloudAccount(
    val provider: String,
    val name: String,
    val agent: String,
    val agentName: String,
    val key: Key? = null,
    val way: String = "machine",
) {
    @Serializable
    data class Key(val last4: String)
}

@Serializable
data class CloudAccounts(val accounts: List<CloudAccount> = emptyList())

@Serializable
data class CloudAccountAnswer(val account: CloudAccount)

/**
 * The machine menu's Cloud row: its second line, whether it can be picked, and Connect GitHub.
 * `low` at 80%: the row names the org alone, and "80% used" sits at its end.
 */
data class CloudRow(val line: String, val greyed: Boolean, val connect: Boolean, val org: CloudOrg?, val low: Boolean = false)

/**
 * `cloud_billing {org}` (#255): the site's plan summary, passed through the server whole, for
 * Settings → Cloud's Plan, Usage and Biggest spenders cards. Buying is the website's alone, and
 * a phone shows no way to it. iOS's CloudBilling.swift.
 */
@Serializable
data class CloudBilling(
    val organization: Org,
    val plan: Plan,
    val period: Period? = null,
    val renewsAt: String? = null,
    val endsAt: String? = null,
    val nextPlan: String? = null,
    val includedCents: Double? = null,
    val includedUsedCents: Double? = null,
    val creditCents: Double? = null,
    val leftCents: Double? = null,
    /** "$31.20 left · about 312 hours at 4 vCPU". */
    val left: String? = null,
    val trial: Trial? = null,
    val warning: Warning? = null,
    /** Set while the org pays nothing: when its saved Cloud work is deleted. */
    val deletesAt: String? = null,
    val lapsedAt: String? = null,
    val ended: Ended? = null,
    val usage: Usage? = null,
) {
    @Serializable data class Org(val id: String, val name: String)
    @Serializable data class Plan(val id: String, val name: String)
    @Serializable data class Period(val start: String, val end: String)
    @Serializable data class Trial(val open: Boolean? = null, val on: Boolean? = null, val cents: Double? = null)
    /** `low` at 80%, `out` at $0, `credit` once credit pays. */
    @Serializable data class Warning(val kind: String, val text: String)
    @Serializable data class Ended(val plan: String, val at: String? = null)
    @Serializable data class Size(val size: String, val seconds: Double, val cents: Double)
    @Serializable data class Spender(
        val key: String,
        /** `task`, `bot` or `base`. */
        val kind: String,
        val title: String? = null,
        /** A bot's name for a task its bot started, else a person's first name. */
        val by: String? = null,
        val size: String,
        val seconds: Double,
        val cents: Double,
    )
    @Serializable data class Usage(
        val from: String,
        val to: String,
        /** One figure per day from `from`, today's still growing. */
        val days: List<Double> = emptyList(),
        val totalCents: Double = 0.0,
        val sizes: List<Size> = emptyList(),
        /** Biggest first. */
        val spenders: List<Spender> = emptyList(),
    )
}

/**
 * The machine menu's Your Boat row (#260): its second line, whether it can be picked, and whether
 * Fix, which opens Settings → Cloud, is what helps. [org] is whose GitHub access clones the repo;
 * Boat bills nobody, so an org's plan or credit never greys it.
 */
data class BoatRow(val line: String, val greyed: Boolean, val fix: Boolean, val org: CloudOrg?, val sizes: List<String>)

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
        if (org.low == true) return CloudRow(org.name, greyed = false, connect = false, org = org, low = true)
        return CloudRow("${org.name} · ${dollars(org.leftCents ?: 0.0)} left", greyed = false, connect = false, org = org)
    }

    const val BILLED_BY_BOAT = "Billed by Boat"
    const val COULDNT_REACH_BOAT = "Couldn't reach Boat"
    const val REMOVE_ONLY = "Remove only keeps those machines on Boat, and the tasks can't reach them until you connect again."

    /** The Cloud terms step (#260), "Cloud 7 · Your own Boat". The In short lines are draft copy, to be checked before launch. */
    const val TERMS_INTRO = "They cover tasks on your own Boat too."
    val termsInShort = listOf(
        "Tasks on your Boat follow the same use rules as Wain Cloud.",
        "Each task gets its own machine on your Boat, on your Boat bill. It's deleted when the task is settled.",
        "Your Boat key or sign-in is kept sealed, and used only for your machines.",
    )
    const val TERMS_NOT_ACCEPTED = "Cloud terms not accepted"

    /** Connected, but not on the terms in force: their Boat tasks keep running, and opening Settings → Cloud asks again. */
    fun renewsTerms(b: BoatState?): Boolean = b?.boat != null && b.terms?.accepted == false

    fun termsTitle(b: BoatState?): String = if (renewsTerms(b)) "The Cloud terms changed" else "Accept the Cloud terms"

    /**
     * Settings → Cloud's Boat row: who it is connected as, why it broke, or not connected, and that
     * the terms weren't accepted where the reader said Not now to them.
     */
    fun boatDetail(a: BoatAccount?, declined: Boolean = false): String {
        a ?: return if (declined) "Not connected · $TERMS_NOT_ACCEPTED" else "Not connected"
        a.broken?.let { return it.message }
        val who = "Connected as ${a.account.name}"
        if (a.unreachable == true) return "$who · $COULDNT_REACH_BOAT"
        return if (declined) "$who · $TERMS_NOT_ACCEPTED" else who
    }

    /** "2 tasks have machines on your Boat.": the Remove confirm's line. */
    fun boatTasks(n: Int): String = if (n == 1) "1 task has its machine on your Boat." else "$n tasks have machines on your Boat."

    /**
     * The Your Boat row, the desktop's `boatRow`: hidden with no connection, Boat not set up on the
     * site, or a repo none of the reader's orgs holds (the Cloud row says why); greyed with Fix where
     * only connecting again helps; greyed alone while Boat doesn't answer.
     */
    fun boatRow(b: BoatState?, s: CloudState?): BoatRow? {
        val account = b?.boat ?: return null
        if (b.available != true || s == null || !s.signedIn || s.repo?.refused != null) return null
        val orgs = s.orgs.orEmpty()
        val holders = s.repo?.let { r -> orgs.filter { it.id in r.orgIds.orEmpty() } } ?: orgs
        val first = holders.firstOrNull() ?: return null
        val org = holders.firstOrNull { it.id == s.repo?.payer } ?: first
        account.broken?.let { return BoatRow(it.message, greyed = true, fix = true, org = org, sizes = emptyList()) }
        val sizes = account.sizes
        if (account.unreachable == true || sizes == null) return BoatRow(COULDNT_REACH_BOAT, greyed = true, fix = false, org = org, sizes = emptyList())
        if (sizes.isEmpty()) return BoatRow("Boat offers none of Cloud's sizes", greyed = true, fix = false, org = org, sizes = emptyList())
        return BoatRow(BILLED_BY_BOAT, greyed = false, fix = false, org = org, sizes = sizes)
    }

    /** The size a Boat pick starts on: the last picked on the Boat where Boat still offers it, else Cloud's default where offered, else the first. */
    fun boatSize(s: CloudState?, sizes: List<String>): String? =
        listOfNotNull(s?.lastBoatSize, s?.defaultSize).firstOrNull { it in sizes } ?: sizes.firstOrNull()

    /** The header's state word. `local` is the phone's own: a wake or a start under way. */
    fun state(m: CloudMachine?, local: String? = null): String {
        local?.let { return it }
        m ?: return "Starting"
        if (m.unreachable != null && m.phase != "deleted") return "Can't reach"
        return when (m.phase) {
            "awake" -> if (m.state == "starting") "Starting" else "Awake"
            "paused" -> if (m.pausedFor == "no_credit") "Paused: out of Cloud time" else "Paused"
            "saved" -> "Saved"
            "deleted" -> "Deleted"
            else -> m.phase.replaceFirstChar { it.uppercase() }
        }
    }

    /**
     * Time awake and cost so far, counted on from the read while it runs: "Awake 2 h 10 min · $0.43".
     * On the reader's Boat, which bills it, no cost, and only while awake.
     */
    fun spend(m: CloudMachine, readAtMs: Long, nowMs: Long): String {
        m.unreachable?.let { return it.message }
        val running = m.phase == "awake" && m.state != "starting"
        val extra = if (running) max(0L, nowMs - readAtMs) / 1000.0 else 0.0
        val awake = "Awake ${duration((m.seconds ?: 0.0) + extra)}"
        if (m.host == "boat") return if (m.phase == "awake") awake else "Wakes on your next message"
        val cents = (m.cents ?: 0.0) + (m.perHourCents ?: 0.0) * extra / 3600
        return "$awake · ${dollars(cents)}"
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

    /** The name a sign-in card gives an agent that signs in on a Cloud machine (#257). */
    fun signInName(harness: String): String? = mapOf("claude_code" to "Claude", "codex" to "Codex")[harness]

    /** The command its login runs, which the sign-in terminal is titled with. */
    fun program(harness: String): String = if (harness == "codex") "codex" else "claude"

    fun signInBody(harness: String): String =
        "${Picks.agentLabels[harness] ?: harness} on this Cloud machine needs you to sign in. Your sign-in stays on this machine. Wain never sees or keeps it."

    const val DEVICE_CODE = "First turn on device code sign-in in ChatGPT's settings."

    /** "API key ····4f2a · in your Vault", or the way it signs in without one. */
    fun accountLine(a: CloudAccount): String = a.key?.let { "API key ····${it.last4} · in your Vault" } ?: "Signs in on each machine"

    /** A Cloud key's line in Settings › Vault: "····4f2a · Claude Code on your Cloud tasks". */
    fun keyDetail(a: CloudAccount): String = "····${a.key?.last4.orEmpty()} · ${Picks.agentLabels[a.agent] ?: a.agentName} on your Cloud tasks"

    /** "These are yours, not Plorigo's." ahead of the desktop's line, as the phones draw it; Boat's part only under its row. */
    fun accountsNote(org: String?, boat: Boolean = false): String {
        val bills = if (boat) "Anthropic and OpenAI bill you for them, and Boat bills you for tasks on your Boat." else "Anthropic and OpenAI bill you for them."
        val line = "API keys let your bots' Cloud tasks run without you. $bills"
        return org?.let { "These are yours, not $it's. $line" } ?: line
    }

    /** Where each provider hands out keys, for the paste sheet's link. */
    fun keyPage(provider: String): String =
        if (provider == "openai") "https://platform.openai.com/api-keys" else "https://console.anthropic.com/settings/keys"

    /** "two organizations": the number in words up to ten. */
    fun count(n: Int): String =
        listOf("zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten").getOrNull(n) ?: "$n"

    // Plans and spend (#255): iOS's CloudText billing extension, line for line.

    private const val DAY = 86_400.0
    /** The size hours are counted at unless a row says otherwise. */
    private const val DEFAULT_SIZE = "4cpu-8gb"

    private fun instant(iso: String?): Instant? = iso?.let { runCatching { Instant.parse(it) }.getOrNull() }

    /** "1 Jan", with the year only for a date more than six months off, as the desktop's card. */
    fun billingDay(iso: String, now: Instant = Instant.now()): String = instant(iso)?.let { dayText(it, now) } ?: iso

    /** The site's billing months are UTC ones, so their days are named in UTC. */
    private fun dayText(at: Instant, now: Instant, utc: Boolean = false): String {
        val far = abs(Duration.between(now, at).seconds) > 183 * 86_400L
        val zone = if (utc) ZoneOffset.UTC else ZoneId.systemDefault()
        return DateTimeFormatter.ofPattern(if (far) "d MMM yyyy" else "d MMM", Locale.UK).format(at.atZone(zone))
    }

    /** "$20", or "$12.50" where it has cents. */
    fun price(cents: Double): String = if (cents % 100 == 0.0) "$${(cents / 100).toInt()}" else dollars(cents)

    /** Free with nothing at all: no plan, credit, trial, warning or clock. The card is one row. */
    fun noPlan(s: CloudBilling): Boolean =
        s.plan.id == "free" && s.trial?.on != true && (s.leftCents ?: 0.0) <= 0 && (s.creditCents ?: 0.0) <= 0 &&
            s.warning == null && s.deletesAt == null && s.lapsedAt == null && s.ended == null

    fun noPlanLine(org: String) = "$org has no Cloud plan."

    /** The line under the plan's name, or null. */
    fun planDetail(s: CloudBilling, now: Instant = Instant.now()): String? {
        val org = s.organization.name
        s.endsAt?.let { return "${s.plan.name} ends ${billingDay(it, now)}. $org moves to Free and keeps its credit." }
        val next = s.nextPlan
        val end = s.period?.end
        if (next != null && end != null) return "Moves to ${next.replaceFirstChar { it.uppercase() }} on ${billingDay(end, now)}"
        s.renewsAt?.let { return "Renews ${billingDay(it, now)}" }
        if (s.trial?.on == true) return "On the ${price(s.trial.cents ?: 0.0)} trial"
        val ended = s.ended
        if (ended?.at != null) return "${ended.plan} ended ${billingDay(ended.at, now)}"
        return null
    }

    /** Days to the deletion while it is inside its last week. */
    private fun lapseDays(s: CloudBilling, now: Instant): Double? {
        val at = instant(s.deletesAt) ?: return null
        val left = Duration.between(now, at).seconds / DAY
        return left.takeIf { it > 0 && it <= 7 }
    }

    enum class StripTone { Warn, Out }

    data class Strip(val tone: StripTone, val text: String)

    /**
     * The strip over the plan: the deletion inside its last week, else $0, else 80%. The phones'
     * words carry no buying: the deletion as the pushes say it.
     */
    fun strip(s: CloudBilling, now: Instant = Instant.now()): Strip? {
        val org = s.organization.name
        val days = lapseDays(s, now)
        if (days != null && s.deletesAt != null) {
            val on = billingDay(s.deletesAt, now)
            return Strip(StripTone.Warn,
                if (days <= 1) "Tomorrow, $on, $org's saved Cloud tasks, bots on Cloud and project setups will be deleted."
                else "$org's saved Cloud tasks, bots on Cloud and project setups will be deleted on $on.")
        }
        val w = s.warning ?: return null
        return when (w.kind) {
            "out" -> Strip(StripTone.Out, w.text)
            "low" -> Strip(StripTone.Warn, w.text)
            else -> null
        }
    }

    /**
     * The balance: "$31.20 left", "about 312 hours at 4 vCPU" (absent at $0), the share of the bar
     * filled (null draws none), its tone (`normal`, `warn`, `out`), and the figures under it.
     */
    data class Meter(val amount: String, val hours: String?, val used: Double?, val tone: String, val start: String, val end: String?)

    /** The trial fills against its own amount, a plan against its included time; credit alone draws no bar. */
    fun meter(s: CloudBilling): Meter {
        val parts = (s.left ?: "${dollars(s.leftCents ?: 0.0)} left").split(" · ")
        val hours = if ((s.leftCents ?: 0.0) > 0 && parts.size > 1) parts.drop(1).joinToString(" · ") else null
        val tone = when (s.warning?.kind) { "out" -> "out"; "low" -> "warn"; else -> "normal" }
        val credit = s.creditCents?.takeIf { it > 0 }?.let { "${dollars(it)} credit" }
        val cents = s.trial?.cents
        if (s.trial?.on == true && cents != null && cents > 0) {
            val spent = min(cents, max(0.0, cents - (s.creditCents ?: 0.0)))
            return Meter(parts[0], hours, spent / cents, tone, "${dollars(spent)} of ${dollars(cents)} used", null)
        }
        val included = s.includedCents
        if (included != null && included > 0) {
            val used = s.includedUsedCents ?: 0.0
            return Meter(parts[0], hours, min(1.0, used / included), tone, "${dollars(used)} of ${dollars(included)} used", credit)
        }
        return Meter(parts[0], hours, null, tone, credit ?: "No credit", null)
    }

    /**
     * The line under the balance once the deletion happened. Credit taking over is the desktop's
     * alone: its sentence names the plan's price, and phones name none (#255).
     */
    fun planInfo(s: CloudBilling, now: Instant = Instant.now()): List<String> {
        val at = s.lapsedAt
        if (at == null || s.deletesAt != null || s.plan.id != "free" || (s.leftCents ?: 0.0) > 0) return emptyList()
        return listOf("${s.organization.name}'s saved Cloud tasks, bots on Cloud and project setups were deleted on ${billingDay(at, now)}, after 30 days with no plan or credit.")
    }

    /** "December" where the billing month is a calendar month, "This month" otherwise. */
    fun monthName(u: CloudBilling.Usage): String {
        val from = instant(u.from)?.atZone(ZoneOffset.UTC) ?: return "This month"
        val to = instant(u.to)?.atZone(ZoneOffset.UTC) ?: return "This month"
        if (from.dayOfMonth != 1 || to.dayOfMonth != 1 || (to.monthValue - from.monthValue + 12) % 12 != 1) return "This month"
        return from.month.getDisplayName(TextStyle.FULL, Locale.UK)
    }

    /** "December: $13.80". */
    fun usageTitle(u: CloudBilling.Usage) = "${monthName(u)}: ${dollars(u.totalCents)}"

    /** The chart's two ends: "1 Dec" and "31 Dec". */
    fun usageEnds(u: CloudBilling.Usage, now: Instant = Instant.now()): Pair<String, String> {
        val from = instant(u.from) ?: return "" to ""
        val last = from.plusSeconds(max(0, u.days.size - 1) * 86_400L)
        return dayText(from, now, utc = true) to dayText(last, now, utc = true)
    }

    enum class BarState { Spent, Today, None }

    data class Bar(val share: Double, val state: BarState)

    /**
     * Each day's bar as a share of the biggest. Today's is still growing, so draws lighter; a day
     * with nothing spent, or still to come, is a stub.
     */
    fun usageBars(u: CloudBilling.Usage, now: Instant = Instant.now()): List<Bar> {
        val top = u.days.maxOrNull() ?: 0.0
        val today = instant(u.from)?.let { floor(Duration.between(it, now).seconds / DAY).toInt() } ?: -1
        return u.days.mapIndexed { i, cents ->
            if (i > today || cents <= 0 || top <= 0) Bar(0.0, BarState.None)
            else Bar(cents / top, if (i == today) BarState.Today else BarState.Spent)
        }
    }

    /** What TalkBack reads for the bars: "1 Dec $3.20, 2 Dec $4.90 so far". */
    fun barsLabel(u: CloudBilling.Usage, now: Instant = Instant.now()): String {
        val from = instant(u.from) ?: return usageTitle(u)
        val spent = u.days.mapIndexedNotNull { i, cents ->
            if (cents > 0) "${dayText(from.plusSeconds(i * 86_400L), now, utc = true)} ${dollars(cents)}" else null
        }
        return if (spent.isEmpty()) "Nothing spent yet" else spent.joinToString(", ") + " so far"
    }

    /** "96 h", "40 min" under an hour, and "(8 vCPU)" after it where `size` isn't the default. */
    fun hours(seconds: Double, size: String? = null): String {
        val time = if (seconds >= 3600) "${Math.round(seconds / 3600)} h" else "${max(1L, Math.round(seconds / 60))} min"
        val cpu = size?.takeIf { it != DEFAULT_SIZE }?.takeWhile { it.isDigit() }?.toIntOrNull() ?: return time
        return "$time ($cpu vCPU)"
    }

    fun spenderTitle(s: CloudBilling.Spender): String =
        s.title ?: when (s.kind) { "bot" -> "A bot"; "base" -> "A project setup"; else -> "A task" }

    /** "Ismat · 22 h". */
    fun spenderLine(s: CloudBilling.Spender): String = listOfNotNull(s.by, hours(s.seconds, s.size)).joinToString(" · ")

    /** "December: $13.80 across 14 tasks". */
    fun spendersLine(u: CloudBilling.Usage) = "${usageTitle(u)} across ${u.spenders.size} ${if (u.spenders.size == 1) "task" else "tasks"}"

    /** The task's line while its machine is paused for want of credit. */
    fun paused(m: CloudMachine?): String? {
        if (m == null || m.phase != "paused" || m.pausedFor != "no_credit") return null
        return m.org?.name?.let { "Paused: $it is out of Cloud time." }
    }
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

    /** The card's month, from `since` alone: "December". In UTC, since the site's month starts at midnight UTC. */
    fun month(since: String?, zone: ZoneId = ZoneOffset.UTC): String? {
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
