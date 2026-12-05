package com.wainhq.wain.ui

import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.CallMade
import androidx.compose.material.icons.automirrored.filled.OpenInNew
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowDropDown
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Error
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material.icons.outlined.CheckCircle
import androidx.compose.material.icons.outlined.ContentPaste
import androidx.compose.material.icons.outlined.Delete
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.Person
import androidx.compose.material.icons.outlined.WarningAmber
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CheckboxDefaults
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.foundation.layout.offset
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import com.wainhq.wain.model.BoatAccount
import com.wainhq.wain.model.BoatState
import com.wainhq.wain.model.BoatTask
import com.wainhq.wain.model.CloudAccount
import com.wainhq.wain.model.CloudBilling
import com.wainhq.wain.model.CloudBotLine
import com.wainhq.wain.model.CloudBots
import com.wainhq.wain.model.CloudSize
import com.wainhq.wain.model.CloudState
import com.wainhq.wain.model.OrgBot
import com.wainhq.wain.model.OrgBots
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.store.Store
import com.wainhq.wain.store.botChat
import com.wainhq.wain.store.loadBoat
import com.wainhq.wain.store.loadCloudAccounts
import com.wainhq.wain.store.orgBots
import com.wainhq.wain.store.removeCloudBot
import com.wainhq.wain.store.removeCloudKey
import com.wainhq.wain.store.saveCloudKey
import com.wainhq.wain.store.serverOfCloudBot
import com.wainhq.wain.store.setCloudWay
import com.wainhq.wain.wire.CloudGitHubLost
import com.wainhq.wain.wire.decodeOrNull
import com.wainhq.wain.wire.double
import com.wainhq.wain.wire.get
import com.wainhq.wain.wire.jsonOf
import com.wainhq.wain.wire.str
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement

// Cloud.swift, restated: Settings › Cloud (#254). The phone holds no Wain account, so every read
// goes through a server's own sign-in.

/** `cloud_orgs`: whether the server is signed in to Wain, the reader's orgs, and the pages Create organization and Link GitHub open. */
@Serializable
data class CloudOrgs(
    val signedIn: Boolean = false,
    /** False while the site keeps Wain Cloud closed to this account; an older server sends none, which reads as open. */
    val open: Boolean = true,
    val orgs: List<CloudOrg> = emptyList(),
    val createOrgUrl: String? = null,
    val linkGithubUrl: String? = null,
) {
    /** Signed in, and the site lets this account use Cloud: the only case Settings shows Cloud in. */
    val available: Boolean get() = signedIn && open
}

/** Which servers can speak for Cloud (#254). The phone holds no Wain account of its own. */
fun cloudServers(store: Store) = store.live.filter { store.serverState[it.id] == ConnState.Connected }.map { it.id }

/** Every connected server's `cloud_orgs`, in order; one that didn't answer is left out, so an empty list means "no answer yet", never "closed". */
suspend fun cloudAnswers(store: Store, servers: List<String>): List<Pair<String, CloudOrgs>> =
    servers.mapNotNull { id -> runCatching { decodeOrNull<CloudOrgs>(store.call(id, "cloud_orgs")) }.getOrNull()?.let { id to it } }

@Serializable
data class CloudOrg(val id: String, val name: String)

/** `cloud_github {org}`: the reader's own GitHub account and every owner the org holds. */
@Serializable
data class GitHubCard(val account: GitHubAccount? = null, val canManage: Boolean = false, val owners: List<GitHubOwner> = emptyList())

@Serializable
data class GitHubAccount(val login: String? = null)

/** `repos` is `"all"`, a count of the chosen repos, or null while the app isn't reaching the owner. */
@Serializable
data class GitHubOwner(
    val id: Long,
    val login: String,
    val type: String? = null,
    val avatar: String? = null,
    val state: String? = null,
    val repos: JsonElement? = null,
    val manageUrl: String? = null,
) {
    val connected: Boolean get() = state == "connected"
}

@Serializable
data class GitHubRepo(val id: Long, val fullName: String)

@Serializable
data class GitHubRepos(val repos: List<GitHubRepo> = emptyList())

/** Settings › Cloud's lines, apart so a test can read them. The same words as the desktop and iPhone. */
object CloudText {
    const val NOTE = "Cloud machines use this to reach your repos, one repo at a time. They can't change GitHub Actions workflows."
    const val NO_ORG = "Cloud belongs to an organization."
    const val LINK_FIRST = "Link your GitHub account first."
    const val DISCONNECT = "Cloud machines lose access to its repos. The Wain GitHub App stays installed on GitHub; remove it there if you want."
    /** The phone knows no site of its own; this is the page every server's `cloud_orgs` names. */
    const val LINK_GITHUB = "https://wainhq.com/app/link-github"

    fun account(account: GitHubAccount?): String = when {
        account == null -> "Not linked"
        account.login != null -> "Linked as ${account.login}"
        else -> "Linked"
    }

    /** "GitHub organization · All repositories", or Not connected once the app stops reaching it. */
    fun owner(o: GitHubOwner): String {
        if (!o.connected) return "Not connected"
        val kind = if (o.type == "Organization") "GitHub organization" else "GitHub account"
        val n = o.repos.double?.toInt()
        return when {
            o.repos.str == "all" -> "$kind · All repositories"
            n != null -> "$kind · $n ${if (n == 1) "repository" else "repositories"}"
            else -> kind
        }
    }

    fun disconnect(owner: String, org: String) = "Disconnect $owner from $org?"

    const val BOAT_KEY_NOTE = "It's kept in your Vault. Tasks you run on your Boat use it, and Boat bills you for them."

    /** The Remove confirm's message: how many tasks, each by name, and what Remove only means. */
    fun removeBoat(tasks: List<BoatTask>): String =
        (listOf(com.wainhq.wain.model.CloudText.boatTasks(tasks.size)) + tasks.map { it.title ?: it.repo } + listOf("", com.wainhq.wain.model.CloudText.REMOVE_ONLY))
            .joinToString("\n")

    fun reposNote(org: String, count: Int) =
        if (count == 1) "$org's Cloud machines can reach this one. Each task gets one of them."
        else "$org's Cloud machines can reach these $count. Each task gets one of them."

    /** A repo under its owner's heading, without the owner. */
    fun repoName(fullName: String, owner: String) =
        if (fullName.startsWith("$owner/", ignoreCase = true)) fullName.drop(owner.length + 1) else fullName

    /** The desktop's hash of the org's id, so one org wears one colour everywhere. */
    fun badge(id: String): Int {
        var hash = 0
        for (c in id) hash = hash * 31 + c.code
        return (kotlin.math.abs(hash.toLong()) % 6).toInt()
    }

    /** The server's message, its repo in mono, and Link GitHub where unlinking was why. */
    fun lost(lost: CloudGitHubLost, repoStyle: SpanStyle = SpanStyle(), linkStyle: SpanStyle = SpanStyle()): AnnotatedString = buildAnnotatedString {
        val at = if (lost.repo.isEmpty()) -1 else lost.message.indexOf(lost.repo)
        if (at < 0) append(lost.message) else {
            append(lost.message.take(at))
            withStyle(repoStyle.merge(SpanStyle(fontFamily = FontFamily.Monospace))) { append(lost.repo) }
            append(lost.message.drop(at + lost.repo.length))
        }
        if (lost.reason == "unlinked") {
            append(" ")
            withLink(LinkAnnotation.Url(LINK_GITHUB, TextLinkStyles(linkStyle))) { append("Link GitHub") }
        }
    }
}

/** The desktop's six org badge colours, in its order. */
private val badgeColours: List<Color>
    get() = listOf(Wain.link, Wain.mark, Wain.add, Color(0xFF8E51FF), Color(0xFFF6339A), Color(0xFF0092B8))

/** At 200% font the boards grow marks to 32 and stack the organization row. */
@Composable
internal fun bigText() = LocalDensity.current.fontScale >= 1.6f

/** An org's initial on its own colour, as Settings › Servers shows it on the desktop. */
@Composable
fun OrgBadge(org: CloudOrg) = OrgBadge(org.id, org.name, if (bigText()) 30.dp else 22.dp)

/** An org's square: its first letter on the colour the desktop's `badgeOf` picks for it. */
@Composable
fun OrgBadge(id: String, name: String, side: Dp) {
    // 12sp from 22dp up, as Settings draws it, 16sp at the payer page's 40dp.
    val letter = if (side < 22.dp) side.value * 0.6f else maxOf(12f, side.value * 0.4f)
    Box(Modifier.size(side).clip(RoundedCornerShape(side * 0.27f)).background(badgeColours[CloudText.badge(id)]), contentAlignment = Alignment.Center) {
        Text(name.trim().take(1).uppercase(), style = Wain.Font.footnoteStrong.copy(color = Wain.onPrimary, fontSize = letter.sp, lineHeight = (letter + 2).sp))
    }
}

internal fun open(context: Context, url: String?) {
    url?.let { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(it))) }
}

/** What Show repositories opens: one owner's repos, as one org sees them. */
data class CloudReposPick(val server: String, val org: CloudOrg, val owner: GitHubOwner)

/**
 * Settings › Cloud: which Wain org, its plan, usage and biggest spenders (#255), and its GitHub
 * card. Read through the first connected server signed in to Wain; read again on coming back to
 * the app, so a connect finished in the browser shows by itself, and every minute while open.
 */
@Composable
fun CloudSettings(
    back: () -> Unit,
    repos: (CloudReposPick) -> Unit,
    spenders: (CloudBilling.Usage) -> Unit,
    project: (CloudProjectRef) -> Unit,
    addProject: (String, CloudOrg) -> Unit,
) {
    val store = LocalStore.current
    val context = LocalContext.current
    val prefs = remember { context.getSharedPreferences("cloud", Context.MODE_PRIVATE) }
    val connected = cloudServers(store)
    var server by remember { mutableStateOf<String?>(null) }
    var orgs by remember { mutableStateOf<CloudOrgs?>(null) }
    var picked by remember { mutableStateOf(prefs.getString("org", null)) }
    var card by remember { mutableStateOf<GitHubCard?>(null) }
    var billing by remember { mutableStateOf<CloudBilling?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(false) }
    var disconnecting by remember { mutableStateOf<GitHubOwner?>(null) }
    var adding by remember { mutableStateOf<CloudAccount?>(null) }
    var removingKey by remember { mutableStateOf<CloudAccount?>(null) }
    var accountsError by remember { mutableStateOf<String?>(null) }
    var askingKey by remember { mutableStateOf(false) }
    // Remove's keep-or-delete question, with the tasks whose machines are on the Boat.
    var removing by remember { mutableStateOf<List<BoatTask>?>(null) }
    // The Cloud terms step (#260), and what its Continue goes on to.
    var termsAsk by remember { mutableStateOf<TermsAsk?>(null) }
    // Not now on the terms: the Boat row says so until they're accepted or the page is left.
    var termsDeclined by remember { mutableStateOf(false) }
    var askedRenewal by remember { mutableStateOf(false) }
    // The terms version the key goes with, where the reader accepted them on the way to it.
    var keyTerms by remember { mutableStateOf<String?>(null) }
    var resumed by remember { mutableIntStateOf(0) }
    val scope = rememberCoroutineScope()
    val org = orgs?.orgs?.let { all -> all.firstOrNull { it.id == picked } ?: all.firstOrNull() }

    // The first connected server Cloud is open to. Servers answering with none (signed out, or closed to
    // the account) close the page, as Settings then shows no Cloud; no answer, as while sockets come back
    // from the browser, keeps what is shown.
    LaunchedEffect(connected, resumed) {
        val answers = cloudAnswers(store, connected)
        val hit = answers.firstOrNull { it.second.available }
        if (hit != null) {
            server = hit.first
            orgs = hit.second
        } else if (answers.isNotEmpty()) back()
    }
    suspend fun read() {
        val s = server ?: return
        val o = org ?: return
        runCatching { decodeOrNull<GitHubCard>(store.call(s, "cloud_github", jsonOf("org" to o.id))) }
            .onSuccess { card = it; error = null }
            .onFailure { error = sentence(it.message ?: "Couldn't read GitHub") }
    }
    // A server from before #255 answers `unknown command`, which leaves the page as it was: no cards, and no error line.
    suspend fun readBilling() {
        val s = server ?: return
        val o = org ?: return
        runCatching { decodeOrNull<CloudBilling>(store.call(s, "cloud_billing", jsonOf("org" to o.id))) }.getOrNull()?.let { billing = it }
    }
    // Every minute while open: a repo added on GitHub shows without a reopen.
    LaunchedEffect(server, org?.id, resumed) {
        while (true) {
            read()
            readBilling()
            delay(60_000)
        }
    }
    // Again on coming back, since Sign in with Boat ends in the browser. Connected but not on the
    // terms in force: asked once each time Settings › Cloud opens.
    LaunchedEffect(server, resumed) {
        server?.let { store.loadBoat(it, fresh = true) }
        if (!askedRenewal && termsAsk == null && com.wainhq.wain.model.CloudText.renewsTerms(store.cloud.boat)) {
            askedRenewal = true
            termsAsk = TermsAsk.Renew
        }
    }
    LifecycleEventEffect(Lifecycle.Event.ON_RESUME) { resumed++ }
    LaunchedEffect(server) {
        val s = server ?: return@LaunchedEffect
        runCatching { store.loadCloudAccounts(s) }
            .onSuccess { accountsError = null }
            .onFailure { accountsError = sentence(it.message ?: "Couldn't read your accounts") }
    }
    // A change to Your accounts through the account's server; a refusal says why under the card.
    fun act(run: suspend (String) -> Unit) {
        val s = server ?: return
        scope.launch {
            runCatching { run(s) }
                .onSuccess { accountsError = null }
                .onFailure { accountsError = sentence(it.message ?: "The server didn't answer.") }
        }
    }

    fun boatCall(work: suspend () -> Unit) {
        busy = true
        scope.launch {
            runCatching { work() }
                .onSuccess { error = null }
                .onFailure { error = sentence(it.message ?: "The server didn't answer.") }
            busy = false
        }
    }
    fun go(ask: TermsAsk, terms: String?) {
        val s = server ?: return
        when (ask) {
            TermsAsk.SignIn -> boatCall { open(context, store.call(s, "cloud_boat_connect", jsonOf("terms" to terms))["url"].str) }
            TermsAsk.Key -> { keyTerms = terms; askingKey = true }
            // Accepts the terms in force for a Boat already connected, which changes nothing else.
            TermsAsk.Renew -> if (terms != null) boatCall {
                store.cloud.heardBoat(decodeOrNull<BoatState>(store.call(s, "cloud_boat_terms", jsonOf("terms" to terms))))
            }
        }
    }
    // Connecting goes through the Cloud terms step first (#260), unless the reader accepted the version
    // in force, at a checkout say. A site from before the terms sends none.
    fun connect(ask: TermsAsk) { if (store.cloud.boat?.terms?.accepted == false) termsAsk = ask else go(ask, null) }
    fun testBoat() {
        val s = server ?: return
        boatCall { store.cloud.heardBoat(decodeOrNull<BoatState>(store.call(s, "cloud_boat_test"))) }
    }
    fun removeBoat(machines: String?, after: () -> Unit = {}) {
        val s = server ?: return
        busy = true
        scope.launch {
            runCatching { store.call(s, "cloud_boat_remove", jsonOf("machines" to machines)) }
                .onSuccess { error = null }
                .onFailure { error = sentence(it.message ?: "The server didn't answer.") }
            store.loadBoat(s, fresh = true)
            busy = false
            after()
        }
    }
    // With tasks on the Boat, asks whether to keep their machines. The held list can be 30 seconds
    // old, so a refusal reads the Boat again and asks where tasks turned up.
    fun askRemove() {
        store.cloud.boat?.boat?.tasks?.takeIf { it.isNotEmpty() }?.let { removing = it; return }
        removeBoat(null) {
            val tasks = store.cloud.boat?.boat?.tasks.orEmpty()
            if (error != null && tasks.isNotEmpty()) { error = null; removing = tasks }
        }
    }

    fun connect() {
        val s = server ?: return
        val o = org ?: return
        busy = true
        scope.launch {
            runCatching { store.call(s, "cloud_github_connect", jsonOf("org" to o.id))["url"].str }
                .onSuccess { open(context, it); error = null }
                .onFailure { error = sentence(it.message ?: "Couldn't start the connect") }
            busy = false
        }
    }

    SettingsPage("Cloud", back) {
        val got = orgs
        when {
            got != null && org == null -> NoOrg(got)
            org != null -> {
                RowGroup(cloudGroupFill, Wain.Radius.xl) {
                    OrgPicker(org, got?.orgs.orEmpty()) { picked = it; prefs.edit().putString("org", it).apply(); card = null; billing = null; error = null }
                }
                billing?.takeIf { it.organization.id == org.id }?.let { b ->
                    CloudPlanCard(b)
                    b.usage?.takeIf { it.totalCents > 0 }?.let { CloudUsageCard(it) }
                    b.usage?.takeIf { it.spenders.isNotEmpty() }?.let { u -> CloudSpendersCard(u) { spenders(u) } }
                }
                server?.let { BotsSection(it, org.id, resumed) }
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text("GitHub", Modifier.padding(horizontal = 4.dp), style = Wain.Font.footnote.copy(color = Wain.secondary))
                    val c = card
                    if (c != null) RowGroup(cloudGroupFill, Wain.Radius.xl) {
                        AccountRow(c.account, link = { open(context, orgs?.linkGithubUrl) })
                        for (owner in c.owners) {
                            HorizontalDivider(color = Wain.hairline)
                            OwnerRow(
                                owner, c.canManage, busy,
                                manage = { open(context, owner.manageUrl) },
                                show = { server?.let { repos(CloudReposPick(it, org, owner)) } },
                                disconnect = { disconnecting = owner },
                                connect = ::connect,
                            )
                        }
                        if (c.canManage) {
                            HorizontalDivider(color = Wain.hairline)
                            ConnectRow(linked = c.account != null, busy = busy, connect = ::connect)
                        }
                    } else if (error == null) {
                        Box(Modifier.fillMaxWidth().heightIn(min = 52.dp), contentAlignment = Alignment.Center) {
                            CircularProgressIndicator(Modifier.size(20.dp), color = Wain.secondary, strokeWidth = 2.dp)
                        }
                    }
                    Text(CloudText.NOTE, Modifier.padding(horizontal = 4.dp), style = Wain.Font.footnote.copy(color = Wain.tertiary))
                }
                YourAccounts(
                    org.name, store.cloud.accounts, accountsError,
                    add = { adding = it }, remove = { removingKey = it },
                    way = { a, way -> act { s -> store.setCloudWay(s, a.provider, way) } },
                    boat = store.cloud.boat?.let { b ->
                        { BoatAccountRow(b, termsDeclined, busy, { connect(TermsAsk.SignIn) }, { connect(TermsAsk.Key) }, ::testBoat, ::askRemove) }
                    },
                )
                server?.let { s -> CloudProjectsGroup(s, org, project) { addProject(s, org) } }
            }
        }
        error?.let { Text(it, Modifier.padding(horizontal = 4.dp), style = Wain.Font.footnote.copy(color = Wain.destructive)) }
    }

    adding?.let { account -> server?.let { s -> CloudKeySheet(account, s) { adding = null } } }
    removingKey?.let { account ->
        AlertDialog(
            onDismissRequest = { removingKey = null },
            containerColor = Wain.well,
            title = { Text("Remove your ${account.name} API key?", style = Wain.Font.body.copy(fontSize = 24.sp, lineHeight = 32.sp)) },
            text = { Text("Your next Cloud task signs in on its machine.", style = Wain.Font.subhead.copy(color = Wain.secondary, fontSize = 14.sp)) },
            confirmButton = {
                TextButton({
                    removingKey = null
                    act { s -> store.removeCloudKey(s, account.provider) }
                }) { Text("Remove", style = Wain.Font.subhead.copy(color = Wain.destructive, fontSize = 14.sp, fontWeight = FontWeight.Medium)) }
            },
            dismissButton = { TextButton({ removingKey = null }) { Text("Cancel", style = Wain.Font.subhead.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium)) } },
        )
    }
    termsAsk?.let { ask ->
        store.cloud.boat?.terms?.let { terms ->
            CloudTermsSheet(
                terms, com.wainhq.wain.model.CloudText.termsTitle(store.cloud.boat),
                changed = com.wainhq.wain.model.CloudText.renewsTerms(store.cloud.boat), toBoat = ask == TermsAsk.SignIn,
                accept = { termsAsk = null; termsDeclined = false; go(ask, terms.version) },
                notNow = { termsAsk = null; termsDeclined = true },
            )
        }
    }
    if (askingKey) BoatKeyDialog({ askingKey = false; keyTerms = null }) { key ->
        askingKey = false
        val terms = keyTerms
        keyTerms = null
        server?.let { s -> boatCall { store.cloud.heardBoat(decodeOrNull<BoatState>(store.call(s, "cloud_boat_key", jsonOf("key" to key, "terms" to terms)))) } }
    }
    removing?.let { tasks ->
        val button = Wain.Font.subhead.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium)
        AlertDialog(
            onDismissRequest = { removing = null },
            containerColor = Wain.well,
            title = { Text("Remove your Boat?", style = Wain.Font.body.copy(fontSize = 24.sp, lineHeight = 32.sp)) },
            text = { Text(CloudText.removeBoat(tasks), style = Wain.Font.subhead.copy(color = Wain.secondary, fontSize = 14.sp)) },
            // Three answers, so they stack at the end rather than sit in one row.
            confirmButton = {
                Column(horizontalAlignment = Alignment.End) {
                    TextButton({ removing = null; removeBoat("delete") }) { Text("Delete their machines and remove", style = button.copy(color = Wain.destructive)) }
                    TextButton({ removing = null; removeBoat("keep") }) { Text("Remove only", style = button) }
                    TextButton({ removing = null }) { Text("Cancel", style = button) }
                }
            },
        )
    }

    disconnecting?.let { owner ->
        AlertDialog(
            onDismissRequest = { disconnecting = null },
            containerColor = Wain.well,
            title = { Text(CloudText.disconnect(owner.login, org?.name.orEmpty()), style = Wain.Font.body.copy(fontSize = 24.sp, lineHeight = 32.sp)) },
            text = { Text(CloudText.DISCONNECT, style = Wain.Font.subhead.copy(color = Wain.secondary, fontSize = 14.sp)) },
            confirmButton = {
                TextButton({
                    disconnecting = null
                    val s = server
                    val o = org
                    if (s != null && o != null) scope.launch {
                        runCatching { store.call(s, "cloud_github_disconnect", jsonOf("org" to o.id, "owner" to owner.id)) }
                            .onSuccess { read() }
                            .onFailure { error = sentence(it.message ?: "Couldn't disconnect") }
                    }
                }) { Text("Disconnect", style = Wain.Font.subhead.copy(color = Wain.destructive, fontSize = 14.sp, fontWeight = FontWeight.Medium)) }
            },
            dismissButton = { TextButton({ disconnecting = null }) { Text("Cancel", style = Wain.Font.subhead.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium)) } },
        )
    }
}

/**
 * Settings › Cloud's Bots card (#258): the size new bots start at, which owners and admins change,
 * and every bot on Cloud in the org with its machine's state and this month's hours and cost. Not
 * drawn where the org can have none and has none. Read again every minute while open.
 */
@Composable
private fun BotsSection(server: String, org: String, resumed: Int) {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    var card by remember(org) { mutableStateOf<OrgBots?>(null) }
    var state by remember { mutableStateOf<CloudState?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    var reread by remember { mutableIntStateOf(0) }
    var removing by remember { mutableStateOf<Pair<OrgBot, String>?>(null) }
    LaunchedEffect(server, org, resumed, reread) {
        while (true) {
            card = store.orgBots(server, org)
            state = runCatching { decodeOrNull<CloudState>(store.call(server, "cloud_state", jsonOf("repo" to null), 30_000)) }.getOrNull()
            delay(60_000)
        }
    }
    val c = card ?: return
    val o = state?.orgs?.firstOrNull { it.id == org }
    // An org off Plus or Pro can make no bot here, but still sees the ones it has.
    if (o?.bots != true && c.bots.isEmpty()) return
    val sizes = state?.sizes.orEmpty()
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp)) {
            Text("Bots", Modifier.weight(1f), style = Wain.Font.footnote.copy(color = Wain.secondary))
            CloudBots.month(c.since)?.let { Text(it, style = Wain.Font.footnote.copy(color = Wain.tertiary)) }
        }
        RowGroup {
            DefaultBotSize(c, o, sizes) { size ->
                scope.launch {
                    runCatching { store.call(server, "set_cloud_bot_size", jsonOf("org" to org, "size" to size)) }
                        .onSuccess { error = null; reread++ }
                        .onFailure { error = sentence(it.message ?: "Couldn't change the size") }
                }
            }
            for (bot in c.bots) {
                HorizontalDivider(color = Wain.hairline)
                OrgBotRow(bot, sizes) { srv -> removing = bot to srv }
            }
        }
        error?.let { Text(it, Modifier.padding(horizontal = 4.dp), style = Wain.Font.footnote.copy(color = Wain.destructive)) }
    }
    removing?.let { (bot, srv) ->
        val button = Wain.Font.subhead.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium)
        AlertDialog(
            onDismissRequest = { removing = null },
            containerColor = Wain.well,
            title = { Text("Remove ${bot.name}?", style = Wain.Font.body.copy(fontSize = 24.sp, lineHeight = 32.sp)) },
            confirmButton = {
                TextButton({
                    removing = null
                    scope.launch {
                        runCatching { store.removeCloudBot(srv) }
                            .onSuccess { error = null; reread++ }
                            .onFailure { error = sentence(it.message ?: "Couldn't remove it") }
                    }
                }) { Text("Remove", style = button.copy(color = Wain.destructive)) }
            },
            dismissButton = { TextButton({ removing = null }) { Text("Cancel", style = button) } },
        )
    }
}

/** "Default size for bots", its size in a menu that only owners and admins can open. */
@Composable
private fun DefaultBotSize(card: OrgBots, org: com.wainhq.wain.model.CloudOrg?, sizes: List<CloudSize>, pick: (String) -> Unit) {
    var open by remember { mutableStateOf(false) }
    val name = com.wainhq.wain.model.CloudText.sizeName(card.defaultSize, sizes).orEmpty()
    Row(
        Modifier.fillMaxWidth().heightIn(min = 64.dp).padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text("Default size for bots", style = Wain.Font.body.copy(lineHeight = 20.sp))
            Text("New bots on Cloud start at this size", style = Wain.Font.footnote.copy(color = Wain.tertiary))
        }
        Box {
            Row(
                Modifier.clip(RoundedCornerShape(Wain.Radius.sm)).border(1.dp, Wain.hairline, RoundedCornerShape(Wain.Radius.sm))
                    .clickable(enabled = card.manage && sizes.isNotEmpty()) { open = true }
                    .semantics(mergeDescendants = true) { contentDescription = "Default size for bots, $name" }
                    .padding(start = 12.dp, end = 8.dp, top = 6.dp, bottom = 6.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(name, style = Wain.Font.footnote.copy(fontFeatureSettings = "tnum"))
                if (card.manage) Glyph24(16.dp) { strokeGlyph("m7 10 5 5 5-5", Wain.secondary, 2f) }
            }
            DropdownMenu(open, { open = false }, containerColor = Wain.well, shape = RoundedCornerShape(12.dp)) {
                for (sz in sizes) {
                    val why = org?.blocked?.get(sz.id)
                    MenuChoice(sz.name, why, enabled = why == null, chosen = sz.id == card.defaultSize) { open = false; pick(sz.id) }
                }
            }
        }
    }
}

/**
 * One bot on Cloud: its face, its machine's state and this month's spend, and a deletion line under it.
 * Opens the reader's own bot's chat, or once its machine is deleted, asks to [remove] its row.
 */
@Composable
private fun OrgBotRow(bot: OrgBot, sizes: List<CloudSize>, remove: (String) -> Unit) {
    val store = LocalStore.current
    val openSession = LocalOpenSession.current
    val phase = CloudBots.phase(bot)
    val server = store.serverOfCloudBot(bot.id)?.takeIf { bot.mine }
    // The reader's own bot opens where its machine is, once the relay lists it.
    val chat = server?.takeIf { phase != null }?.let { srv ->
        store.bots[srv]?.firstNotNullOfOrNull { store.botChat(srv, it).lastOrNull() }
    }
    val tap: Modifier = when {
        phase == null && server != null -> Modifier.clickable(onClickLabel = "Remove") { remove(server) }
        chat != null && openSession != null -> Modifier.clickable(onClickLabel = "Open chat") { openSession(chat) }
        else -> Modifier
    }
    val line = CloudBots.rowLine(bot)
    Column(
        Modifier.fillMaxWidth().then(tap)
            .padding(start = 16.dp, end = 16.dp, top = 12.dp, bottom = if (line != null) 16.dp else 12.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = 40.dp).semantics(mergeDescendants = true) {},
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            BotFace(bot.id, bot.avatar, 36.dp, Modifier.alpha(if (phase == null) 0.45f else 1f))
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(bot.name, style = Wain.Font.body.copy(lineHeight = 20.sp))
                // The dot sits on the first line's baseline, so wrapped text leaves it beside the state.
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    if (phase != null) Box(
                        Modifier.alignBy { it.measuredHeight }.size(7.dp).clip(CircleShape)
                            .background(if (bot.phase == "awake") Wain.add else Wain.tertiary),
                    )
                    Text(CloudBots.state(bot, sizes), Modifier.alignByBaseline(), style = Wain.Font.footnote.copy(color = Wain.tertiary, fontFeatureSettings = "tnum"))
                }
            }
            if (phase != null) Text(CloudBots.spend(bot), style = Wain.Font.footnote.copy(color = Wain.secondary, fontFeatureSettings = "tnum"))
        }
        line?.let { BotLineBox(it) }
    }
}

/** A deletion line under a Bots card row: amber before, grey after. */
@Composable
private fun BotLineBox(line: CloudBotLine) {
    val before = line.kind == "deletes"
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.tile)).background(if (before) Wain.mark.copy(alpha = 0.18f) else Wain.card)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (before) Icon(Icons.Outlined.WarningAmber, null, Modifier.padding(top = 1.dp).size(18.dp), tint = Wain.mark)
        else Icon(Icons.Outlined.Delete, null, Modifier.padding(top = 1.dp).size(16.dp), tint = Wain.tertiary)
        Text(line.text, Modifier.weight(1f), style = Wain.Font.footnote.copy(color = if (before) Wain.text else Wain.secondary))
    }
}

/**
 * Your accounts' Boat row (#260): the reader's own Boat, drawn to "Cloud 7 · Your own Boat" on "Android — tabs".
 * Nothing until the server answers, and nothing where it won't (an older server, Cloud not open to
 * the account).
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun BoatAccountRow(state: BoatState, declined: Boolean, busy: Boolean, signIn: () -> Unit, askKey: () -> Unit, test: () -> Unit, remove: () -> Unit) {
    val account: BoatAccount? = state.boat
    val big = bigText()
    var menu by remember { mutableStateOf(false) }
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = 16.dp, end = if (account != null) 4.dp else 16.dp, top = 12.dp, bottom = 14.dp),
        horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Box(Modifier.padding(top = 8.dp)) { Glyph24(if (big) 32.dp else 24.dp) { boatGlyph(Wain.secondary) } }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text("Boat", style = Wain.Font.body)
            Text(com.wainhq.wain.model.CloudText.boatDetail(account, declined),
                style = Wain.Font.footnote.copy(color = if (account?.broken != null) Wain.destructive else Wain.tertiary))
            val pills: @Composable () -> Unit = {
                if (account == null) {
                    if (state.signIn == true) OutlinedPill("Sign in with Boat", !busy, signIn)
                    OutlinedPill("Use an API key", !busy, askKey)
                } else if (account.broken != null) OutlinedPill("Connect again", !busy) { if (account.way == "sign_in") signIn() else askKey() }
            }
            // At 200% the pills stack, as the board draws them.
            if (account == null || account.broken != null) {
                if (big) Column(Modifier.padding(top = 10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) { pills() }
                else FlowRow(Modifier.padding(top = 10.dp), horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) { pills() }
            }
        }
        if (account != null) Box {
            MoreButton("Boat options") { if (!busy) menu = true }
            DropdownMenu(menu, { menu = false }, Modifier.width(220.dp), containerColor = Wain.well, shape = RoundedCornerShape(12.dp)) {
                DropdownMenuItem(
                    text = { Text("Test", style = Wain.Font.body) },
                    leadingIcon = { Icon(Icons.Outlined.CheckCircle, null, Modifier.size(20.dp), tint = Wain.secondary) },
                    onClick = { menu = false; test() },
                )
                DropdownMenuItem(
                    text = { Text("Remove", style = Wain.Font.body.copy(color = Wain.destructive)) },
                    leadingIcon = { Icon(Icons.Outlined.Delete, null, Modifier.size(20.dp), tint = Wain.destructive) },
                    onClick = { menu = false; remove() },
                )
            }
        }
    }
}

/** Where the Cloud terms step goes on to: Boat's sign-in, the key, or nothing more for a Boat already connected whose terms changed. */
private enum class TermsAsk { SignIn, Key, Renew }

/**
 * The Cloud terms step (#260), "Cloud 7 · Your own Boat" on "Android — tabs": what they say in short,
 * a link to them, and Continue once ticked, as the website's checkout asks. Not now, back or a swipe
 * away all say no. At 200% the heading stays put, the rest scrolls and the buttons stack.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun CloudTermsSheet(terms: BoatState.Terms, title: String, changed: Boolean, toBoat: Boolean, accept: () -> Unit, notNow: () -> Unit) {
    val context = LocalContext.current
    val big = bigText()
    var ticked by remember { mutableStateOf(false) }
    val box = if (Wain.dark) Wain.raised else Wain.card
    val ink = if (Wain.dark) Wain.primary else Wain.text
    val button = Wain.Font.subhead.copy(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium, letterSpacing = 0.14.sp)
    // At 200% the sheet fills the screen; as drawn, the status bar stays on the scrim above it.
    ModalBottomSheet(notNow, Modifier.statusBarsPadding(), sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Wain.menu,
        shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)) {
        Column(Modifier.fillMaxWidth().navigationBarsPadding()) {
            Column(Modifier.padding(start = 24.dp, end = 24.dp, bottom = 12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(title, style = Wain.Font.body.copy(fontSize = 22.sp, lineHeight = 28.sp))
                Text(com.wainhq.wain.model.CloudText.TERMS_INTRO, style = Wain.Font.subhead.copy(color = Wain.secondary, fontSize = 14.sp))
                terms.changes?.takeIf { changed }?.let { page ->
                    Row(
                        Modifier.padding(top = 2.dp).clickable { open(context, page) },
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text("What changed", style = button.copy(textDecoration = TextDecoration.Underline))
                        Icon(Icons.AutoMirrored.Filled.CallMade, null, Modifier.size(14.dp), tint = Wain.text)
                    }
                }
            }
            if (big) HorizontalDivider(color = Wain.hairline)
            Column(
                Modifier.weight(1f, fill = false).verticalScroll(rememberScrollState()).padding(start = 16.dp, end = 16.dp, top = if (big) 12.dp else 0.dp, bottom = 8.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Column(
                    Modifier.fillMaxWidth().clip(RoundedCornerShape(16.dp)).background(box).padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Text("In short", style = Wain.Font.subhead.copy(color = Wain.secondary, fontSize = 14.sp, fontWeight = FontWeight.Medium))
                    // A fixed 24sp leading swallows the gap between lines at 200%; the board keeps it tight there.
                    val lines = Wain.Font.body.copy(lineHeight = if (big) 1.27.em else 24.sp)
                    for (line in com.wainhq.wain.model.CloudText.termsInShort) Text(line, style = lines)
                }
                // The tick is its own control, so the link in the sentence still opens the terms.
                Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(
                        ticked, { ticked = it }, Modifier.offset(x = (-7).dp).semantics { contentDescription = "I accept the Cloud terms" },
                        colors = CheckboxDefaults.colors(checkedColor = ink, checkmarkColor = Wain.onPrimary, uncheckedColor = Wain.secondary),
                    )
                    Text(
                        buildAnnotatedString {
                            append("I accept the ")
                            val words = SpanStyle(textDecoration = TextDecoration.Underline)
                            val url = terms.url
                            if (url == null) withStyle(words) { append("Cloud terms") }
                            else withLink(LinkAnnotation.Url(url, TextLinkStyles(words))) { append("Cloud terms") }
                            append(".")
                        },
                        Modifier.weight(1f).offset(x = (-4).dp).pointerInput(Unit) { detectTapGestures { ticked = !ticked } },
                        style = Wain.Font.body.copy(lineHeight = 24.sp),
                    )
                }
                val next = if (toBoat) "Continue to Boat" else "Continue"
                val go: @Composable (Modifier) -> Unit = { m ->
                    Row(
                        m.heightIn(min = if (big) 56.dp else 40.dp).clip(CircleShape).background(if (ticked) ink else Wain.raised)
                            .clickable(enabled = ticked, onClick = accept).padding(horizontal = 24.dp, vertical = if (big) 10.dp else 0.dp),
                        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
                    ) {
                        Text(next, style = button.copy(color = if (ticked) Wain.onPrimary else Wain.tertiary))
                        if (toBoat) Icon(Icons.AutoMirrored.Filled.CallMade, "Opens your browser", Modifier.size(if (big) 24.dp else 16.dp),
                            tint = if (ticked) Wain.onPrimary else Wain.tertiary)
                    }
                }
                if (big) Column(Modifier.fillMaxWidth().padding(top = 4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    go(Modifier.fillMaxWidth())
                    Box(Modifier.fillMaxWidth().heightIn(min = 56.dp).clip(CircleShape).clickable(onClick = notNow), Alignment.Center) {
                        Text("Not now", style = button)
                    }
                } else Row(
                    Modifier.fillMaxWidth().padding(start = 8.dp, end = 8.dp, top = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End), verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(notNow) { Text("Not now", style = button) }
                    go(Modifier)
                }
            }
        }
    }
}

/** The Boat row's outlined pill: a hairline ring, 14sp medium, as the board draws Sign in with Boat. */
@Composable
private fun OutlinedPill(label: String, enabled: Boolean, onClick: () -> Unit) {
    Box(
        Modifier.clip(CircleShape).border(1.dp, Wain.hairline, CircleShape).clickable(enabled = enabled, onClick = onClick)
            .alpha(if (enabled) 1f else 0.38f).heightIn(min = 40.dp).padding(horizontal = 16.dp, vertical = 10.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(label, style = Wain.Font.subhead.copy(color = Wain.text, fontWeight = FontWeight.Medium, fontSize = 14.sp, lineHeight = 20.sp))
    }
}

/** A Boat API key, typed hidden. It goes to the site's Vault through the server and is never kept here. */
@Composable
private fun BoatKeyDialog(dismiss: () -> Unit, save: (String) -> Unit) {
    var key by remember { mutableStateOf("") }
    val button = Wain.Font.subhead.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium)
    AlertDialog(
        onDismissRequest = dismiss,
        containerColor = Wain.well,
        title = { Text("Add a Boat API key", style = Wain.Font.body.copy(fontSize = 24.sp, lineHeight = 32.sp)) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                Text(CloudText.BOAT_KEY_NOTE, style = Wain.Font.subhead.copy(color = Wain.secondary, fontSize = 14.sp))
                OutlinedTextField(
                    key, { key = it }, Modifier.fillMaxWidth(), label = { Text("API key") }, singleLine = true,
                    visualTransformation = PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false),
                    colors = OutlinedTextFieldDefaults.colors(focusedBorderColor = Wain.link, focusedLabelColor = Wain.link, cursorColor = Wain.text),
                )
            }
        },
        confirmButton = { TextButton({ save(key.trim()) }, enabled = key.isNotBlank()) { Text("Save", style = button) } },
        dismissButton = { TextButton(dismiss) { Text("Cancel", style = button) } },
    )
}

/** In no org: one card and the way on. */
@Composable
private fun NoOrg(orgs: CloudOrgs) {
    val context = LocalContext.current
    Column(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.lg)).background(Wain.raised).padding(start = 20.dp, end = 20.dp, top = 28.dp, bottom = 24.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Text(CloudText.NO_ORG, style = Wain.Font.body, textAlign = TextAlign.Center)
        orgs.createOrgUrl?.let { url -> RowPill("Create organization", wide = true) { open(context, url) } }
    }
}

@Composable
private fun OrgPicker(org: CloudOrg, orgs: List<CloudOrg>, pick: (String) -> Unit) {
    var open by remember { mutableStateOf(false) }
    // At 200% the name moves under its label, as the board draws it.
    val stacked = bigText()
    val picked: @Composable () -> Unit = {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            OrgBadge(org)
            Text(org.name, style = Wain.Font.body.copy(color = Wain.secondary))
            Icon(Icons.Filled.ArrowDropDown, null, Modifier.size(20.dp), tint = Wain.secondary)
        }
    }
    Box {
        val row = Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable { open = true }
            .semantics { contentDescription = "Organization, ${org.name}" }
            .padding(start = 16.dp, end = 12.dp, top = 12.dp, bottom = 12.dp)
        if (stacked) Column(row, verticalArrangement = Arrangement.spacedBy(4.dp)) { Text("Organization", style = Wain.Font.body); picked() }
        else Row(row, verticalAlignment = Alignment.CenterVertically) { Text("Organization", Modifier.weight(1f), style = Wain.Font.body); picked() }
        DropdownMenu(open, { open = false }, Modifier.width(204.dp), offset = DpOffset(176.dp, 0.dp), containerColor = Wain.well, shape = RoundedCornerShape(12.dp)) {
            for (o in orgs) DropdownMenuItem(
                text = { Text(o.name, style = Wain.Font.body) },
                onClick = { open = false; pick(o.id) },
                modifier = if (o.id == org.id) Modifier.background(Wain.text.copy(alpha = 0.1f)) else Modifier,
                leadingIcon = { OrgBadge(o) },
                trailingIcon = if (o.id == org.id) ({ Icon(Icons.Filled.Check, "Chosen", Modifier.size(20.dp), tint = Wain.text) }) else null,
            )
        }
    }
}

/**
 * One GitHub row: a 24dp mark (32 at 200%), a title over its state, and what it offers. `end` is
 * 4 beside a 48dp button, so its icon lines up 16 in, as the board draws it.
 */
@Composable
private fun GitHubRow(title: String, detail: String?, alarm: Boolean = false, dim: Boolean = false, end: Int = 4, onClick: (() -> Unit)? = null,
                      lead: @Composable (Int) -> Unit, trailing: @Composable () -> Unit = {}) {
    val big = bigText()
    Row(
        Modifier.fillMaxWidth().heightIn(min = if (detail != null) 64.dp else 56.dp).then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
            .alpha(if (dim) 0.38f else 1f).padding(start = 16.dp, end = end.dp, top = 12.dp, bottom = 12.dp),
        verticalAlignment = if (big) Alignment.Top else Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Box(Modifier.padding(top = if (big) 4.dp else 0.dp), contentAlignment = Alignment.Center) { lead(if (big) 32 else 24) }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, style = Wain.Font.body)
            detail?.let { Text(it, style = Wain.Font.footnote.copy(color = if (alarm) Wain.destructive else Wain.tertiary)) }
        }
        trailing()
    }
}

@Composable
private fun AccountRow(account: GitHubAccount?, link: () -> Unit) {
    val context = LocalContext.current
    var menu by remember { mutableStateOf(false) }
    GitHubRow("Your GitHub account", CloudText.account(account), lead = {
        Icon(Icons.Outlined.Person, null, Modifier.size(it.dp), tint = Wain.secondary)
    }) {
        // One link per Wain account: the site reads the first, so there is no "link another".
        val login = account?.login
        if (account == null) RowPill("Link GitHub", onClick = link)
        else if (login != null) Box {
            MoreButton("Your GitHub account options") { menu = true }
            DropdownMenu(menu, { menu = false }, Modifier.width(220.dp), containerColor = Wain.well, shape = RoundedCornerShape(12.dp)) {
                DropdownMenuItem(
                    text = { Text("Open on GitHub", style = Wain.Font.body) },
                    trailingIcon = { Icon(Icons.AutoMirrored.Filled.OpenInNew, null, Modifier.size(18.dp), tint = Wain.secondary) },
                    onClick = { menu = false; open(context, "https://github.com/$login") },
                )
            }
        }
    }
}

@Composable
private fun OwnerRow(owner: GitHubOwner, canManage: Boolean, busy: Boolean, manage: () -> Unit, show: () -> Unit, disconnect: () -> Unit, connect: () -> Unit) {
    var menu by remember { mutableStateOf(false) }
    GitHubRow(owner.login, CloudText.owner(owner), alarm = !owner.connected, lead = { Avatar(owner.avatar, it, owner.login) }) {
        when {
            owner.connected -> Box {
                MoreButton("${owner.login} options") { menu = true }
                DropdownMenu(menu, { menu = false }, Modifier.width(220.dp), containerColor = Wain.well, shape = RoundedCornerShape(12.dp)) {
                    if (owner.manageUrl != null) DropdownMenuItem(
                        text = { Text("Manage on GitHub", style = Wain.Font.body) },
                        trailingIcon = { Icon(Icons.AutoMirrored.Filled.OpenInNew, null, Modifier.size(18.dp), tint = Wain.secondary) },
                        onClick = { menu = false; manage() },
                    )
                    DropdownMenuItem(text = { Text("Show repositories", style = Wain.Font.body) }, onClick = { menu = false; show() })
                    if (canManage) {
                        HorizontalDivider(Modifier.padding(vertical = 8.dp), color = Wain.hairline)
                        DropdownMenuItem(text = { Text("Disconnect", style = Wain.Font.body.copy(color = Wain.destructive)) }, onClick = { menu = false; disconnect() })
                    }
                }
            }
            canManage -> RowPill("Connect again", enabled = !busy, onClick = connect)
        }
    }
}

@Composable
private fun ConnectRow(linked: Boolean, busy: Boolean, connect: () -> Unit) {
    GitHubRow(
        "Connect GitHub", if (linked) null else CloudText.LINK_FIRST, dim = !linked, end = 16,
        onClick = if (linked && !busy) connect else null,
        lead = { Icon(Icons.Filled.Add, null, Modifier.size(it.dp), tint = Wain.text) },
    )
}

/**
 * Your accounts (#257): how the agents on the reader's Cloud machines sign in, per provider, then the
 * reader's Boat. The reader's own, the same in every org. Paper's "Cloud 4 · Agent sign-in", Android
 * board 1, and "Cloud 7 · Your own Boat".
 */
@Composable
private fun YourAccounts(
    org: String, accounts: List<CloudAccount>?, error: String?,
    add: (CloudAccount) -> Unit, remove: (CloudAccount) -> Unit, way: (CloudAccount, String) -> Unit,
    boat: (@Composable () -> Unit)?,
) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text("Your accounts", Modifier.padding(horizontal = 4.dp), style = Wain.Font.footnote.copy(color = Wain.secondary))
        if (accounts == null && error == null) Box(Modifier.fillMaxWidth().heightIn(min = 52.dp), contentAlignment = Alignment.Center) {
            CircularProgressIndicator(Modifier.size(20.dp), color = Wain.secondary, strokeWidth = 2.dp)
        }
        if (!accounts.isNullOrEmpty() || boat != null) RowGroup {
            accounts.orEmpty().forEachIndexed { i, a ->
                if (i > 0) HorizontalDivider(color = Wain.hairline)
                var menu by remember { mutableStateOf(false) }
                GitHubRow("${a.agentName} (${a.name})", com.wainhq.wain.model.CloudText.accountLine(a), lead = {
                    Icon(Icons.Filled.Terminal, null, Modifier.size(it.dp), tint = Wain.secondary)
                }) {
                    if (a.key != null) Box {
                        MoreButton("${a.agentName} (${a.name}) options") { menu = true }
                        DropdownMenu(menu, { menu = false }, Modifier.width(200.dp), containerColor = Wain.well, shape = RoundedCornerShape(12.dp)) {
                            DropdownMenuItem(text = { Text("Replace", style = Wain.Font.body) }, onClick = { menu = false; add(a) })
                            DropdownMenuItem(text = { Text("Remove", style = Wain.Font.body.copy(color = Wain.destructive)) }, onClick = { menu = false; remove(a) })
                        }
                    }
                }
                HorizontalDivider(color = Wain.hairline)
                if (a.key != null) WayRow(a) { way(a, it) }
                else GitHubRow("Add an ${a.name} API key", null, end = 16, onClick = { add(a) }, lead = {
                    Icon(Icons.Filled.Add, null, Modifier.size(it.dp), tint = Wain.text)
                })
            }
            if (boat != null) {
                if (!accounts.isNullOrEmpty()) HorizontalDivider(color = Wain.hairline)
                boat()
            }
        }
        error?.let { Text(it, Modifier.padding(horizontal = 4.dp), style = Wain.Font.footnote.copy(color = Wain.destructive)) }
        Text(com.wainhq.wain.model.CloudText.accountsNote(org, boat = boat != null), Modifier.padding(horizontal = 4.dp), style = Wain.Font.footnote.copy(color = Wain.tertiary))
    }
}

/** Which way Cloud tasks sign the agent in, under an account with a key: an outlined dropdown, as M3 draws one. */
@Composable
private fun WayRow(a: CloudAccount, pick: (String) -> Unit) {
    var open by remember { mutableStateOf(false) }
    val words = if (a.way == "key") "API key" else "Sign in on each machine"
    val stacked = bigText()
    val picked: @Composable () -> Unit = {
        Box {
            Row(
                Modifier.heightIn(min = 40.dp).clip(RoundedCornerShape(Wain.Radius.sm)).border(1.dp, Wain.hairline, RoundedCornerShape(Wain.Radius.sm))
                    .clickable { open = true }.semantics { contentDescription = "Cloud tasks use, $words" }.padding(start = 12.dp, end = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(words, style = Wain.Font.body)
                Icon(Icons.Filled.ArrowDropDown, null, Modifier.size(20.dp), tint = Wain.secondary)
            }
            DropdownMenu(open, { open = false }, Modifier.width(240.dp), containerColor = Wain.well, shape = RoundedCornerShape(12.dp)) {
                for ((wire, label) in listOf("key" to "API key", "machine" to "Sign in on each machine")) DropdownMenuItem(
                    text = { Text(label, style = Wain.Font.body) },
                    onClick = { open = false; if (wire != a.way) pick(wire) },
                    modifier = if (wire == a.way) Modifier.background(Wain.text.copy(alpha = 0.1f)) else Modifier,
                    trailingIcon = if (wire == a.way) ({ Icon(Icons.Filled.Check, "Chosen", Modifier.size(20.dp), tint = Wain.text) }) else null,
                )
            }
        }
    }
    // Indented to the row's text, as the board draws it.
    val row = Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(start = if (stacked) 64.dp else 56.dp, end = 16.dp, top = 8.dp, bottom = 8.dp)
    if (stacked) Column(row, verticalArrangement = Arrangement.spacedBy(4.dp)) { Text("Cloud tasks use", style = Wain.Font.body); picked() }
    else Row(row, verticalAlignment = Alignment.CenterVertically) { Text("Cloud tasks use", Modifier.weight(1f), style = Wain.Font.body); picked() }
}

/**
 * Add an Anthropic (or OpenAI) API key by paste (#257, board 2): sent once to the site through the
 * account's server, sealed there, and kept nowhere on the phone. `saved` hears it once the site took it.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CloudKeySheet(account: CloudAccount, server: String, saved: () -> Unit = {}, dismiss: () -> Unit) {
    val store = LocalStore.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var key by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    val filled = key.isNotBlank()
    val ink = Wain.text
    fun save() {
        if (!filled || busy) return
        busy = true
        error = null
        scope.launch {
            runCatching { store.saveCloudKey(server, account.provider, key.trim()) }
                .onSuccess { key = ""; saved(); dismiss() }
                .onFailure { error = sentence(it.message ?: "The server didn't answer."); busy = false }
        }
    }
    ModalBottomSheet({ if (!busy) dismiss() }, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Wain.card,
        shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)) {
        Column(Modifier.fillMaxWidth().navigationBarsPadding().padding(start = 16.dp, end = 16.dp, bottom = 8.dp), verticalArrangement = Arrangement.spacedBy(16.dp)) {
            Column(Modifier.padding(horizontal = 4.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text("${account.name} API key", style = Wain.Font.body.copy(fontSize = 22.sp, lineHeight = 28.sp))
                Text(
                    "It's kept in your Vault. Your Cloud tasks use it for ${com.wainhq.wain.model.Picks.agentLabels[account.agent] ?: "Claude Code"}, and your bots' tasks run without you.",
                    style = Wain.Font.subhead.copy(color = Wain.secondary),
                )
            }
            Row(
                Modifier.fillMaxWidth().heightIn(min = 56.dp).clip(RoundedCornerShape(topStart = 4.dp, topEnd = 4.dp)).background(Wain.raised)
                    .drawBehind { drawRect(ink, Offset(0f, size.height - 2.dp.toPx()), Size(size.width, 2.dp.toPx())) }
                    .padding(start = 16.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text("API key", style = Wain.Font.footnote.copy(fontSize = 12.sp, lineHeight = 16.sp))
                    Box(contentAlignment = Alignment.CenterStart) {
                        if (key.isEmpty()) Text("Paste your key", style = Wain.Font.body.copy(color = Wain.tertiary), maxLines = 1)
                        BasicTextField(
                            key, { key = it; error = null },
                            Modifier.fillMaxWidth().semantics { contentDescription = "API key" },
                            enabled = !busy,
                            singleLine = true,
                            textStyle = Wain.Font.body,
                            cursorBrush = SolidColor(Wain.text),
                            // Masked, and no autofill hint, so no password manager offers to keep it.
                            visualTransformation = PasswordVisualTransformation(),
                            keyboardOptions = KeyboardOptions(
                                capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false,
                                keyboardType = KeyboardType.Password, imeAction = ImeAction.Done,
                            ),
                            keyboardActions = KeyboardActions(onDone = { save() }),
                        )
                    }
                }
                Row(
                    Modifier.height(40.dp).clip(CircleShape).background(Wain.card).clickable(enabled = !busy) {
                        val clip = (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).primaryClip
                        clip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(context)?.toString()?.trim()?.let { key = it; error = null }
                    }.padding(start = 12.dp, end = 16.dp),
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(Icons.Outlined.ContentPaste, null, Modifier.size(18.dp), tint = Wain.text)
                    Text("Paste", style = Wain.Font.subhead.copy(fontSize = 14.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium))
                }
            }
            error?.let { Text(it, Modifier.padding(horizontal = 4.dp), style = Wain.Font.footnote.copy(color = Wain.destructive)) }
            Row(
                Modifier.padding(horizontal = 4.dp).clickable { open(context, com.wainhq.wain.model.CloudText.keyPage(account.provider)) },
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text("Get a key from ${account.name}", style = Wain.Font.subhead.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium, textDecoration = TextDecoration.Underline))
                Icon(Icons.AutoMirrored.Filled.CallMade, null, Modifier.size(14.dp), tint = Wain.text)
            }
            Row(Modifier.fillMaxWidth().padding(top = 8.dp), horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.End)) {
                TextButton({ dismiss() }, enabled = !busy) { Text("Cancel", style = Wain.Font.subhead.copy(fontSize = 14.sp, fontWeight = FontWeight.Medium)) }
                Box(
                    Modifier.height(40.dp).clip(CircleShape).background(if (filled && !busy) Wain.primary else Wain.raised)
                        .clickable(enabled = filled && !busy, onClick = ::save).padding(horizontal = 24.dp),
                    Alignment.Center,
                ) {
                    Text(if (busy) "Saving…" else "Save", style = Wain.Font.subhead.copy(
                        fontSize = 14.sp, fontWeight = FontWeight.Medium, color = if (filled && !busy) Wain.onPrimary else Wain.tertiary,
                    ))
                }
            }
        }
    }
}

/** The row's ⋮: a 48dp target, its dots 32 at 200% as the board draws them. */
@Composable
private fun MoreButton(label: String, onClick: () -> Unit) {
    IconButton(onClick) { Icon(Icons.Filled.MoreVert, label, Modifier.size(if (bigText()) 32.dp else 24.dp), tint = Wain.secondary) }
}

/** The near-white pill: Link GitHub and Connect again inside a row (12 in from its 4dp edge), Create organization wide in a card. */
@Composable
private fun RowPill(label: String, wide: Boolean = false, enabled: Boolean = true, onClick: () -> Unit) {
    Box(
        Modifier.padding(end = if (wide) 0.dp else 12.dp).heightIn(min = 40.dp).clip(CircleShape).background(Wain.primary).clickable(enabled = enabled, onClick = onClick)
            .alpha(if (enabled) 1f else 0.38f).padding(horizontal = if (wide) 24.dp else 20.dp, vertical = 10.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(label, style = Wain.Font.subhead.copy(color = Wain.onPrimary, fontWeight = FontWeight.Medium, fontSize = 14.sp))
    }
}

/** Show repositories: what the Wain GitHub App reaches on one owner, and GitHub's page for changing it. */
@Composable
fun CloudRepos(pick: CloudReposPick, back: () -> Unit) {
    val store = LocalStore.current
    val context = LocalContext.current
    var repos by remember { mutableStateOf<List<GitHubRepo>?>(null) }
    var error by remember { mutableStateOf<String?>(null) }
    LaunchedEffect(pick) {
        runCatching { decodeOrNull<GitHubRepos>(store.call(pick.server, "cloud_github_repos", jsonOf("org" to pick.org.id, "owner" to pick.owner.id)))?.repos.orEmpty() }
            .onSuccess { repos = it }
            .onFailure { error = sentence(it.message ?: "Couldn't read the repositories") }
    }
    SettingsPage("Repositories", back) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(pick.owner.login, Modifier.padding(horizontal = 4.dp), style = Wain.Font.footnote.copy(color = Wain.secondary))
            val list = repos
            when {
                list != null -> {
                    if (list.isNotEmpty()) RowGroup {
                        list.forEachIndexed { i, r ->
                            if (i > 0) HorizontalDivider(color = Wain.hairline)
                            Row(
                                Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = 16.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp),
                            ) {
                                Icon(Icons.Outlined.Folder, null, Modifier.size(24.dp), tint = Wain.secondary)
                                Text(CloudText.repoName(r.fullName, pick.owner.login), style = Wain.Font.body.copy(fontFamily = FontFamily.Monospace, fontSize = 15.sp))
                            }
                        }
                    }
                    Text(CloudText.reposNote(pick.org.name, list.size), Modifier.padding(horizontal = 4.dp), style = Wain.Font.footnote.copy(color = Wain.tertiary))
                }
                error != null -> Text(error!!, Modifier.padding(horizontal = 4.dp), style = Wain.Font.footnote.copy(color = Wain.destructive))
                else -> Box(Modifier.fillMaxWidth().heightIn(min = 52.dp), contentAlignment = Alignment.Center) {
                    CircularProgressIndicator(Modifier.size(20.dp), color = Wain.secondary, strokeWidth = 2.dp)
                }
            }
        }
        pick.owner.manageUrl?.let { url -> RowGroup { SettingsRow("Change on GitHub", external = true) { open(context, url) } } }
    }
}

/** A task's one line saying why GitHub stopped (#254): the repo in mono, Link GitHub where unlinking was why. */
@Composable
fun CloudLostLine(lost: CloudGitHubLost) {
    Row(verticalAlignment = Alignment.Top, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Icon(Icons.Filled.Error, null, Modifier.padding(top = 1.dp).size(18.dp), tint = Wain.destructive)
        Text(
            CloudText.lost(lost, SpanStyle(color = Wain.text), SpanStyle(color = Wain.text, fontWeight = FontWeight.SemiBold, textDecoration = TextDecoration.Underline)),
            style = Wain.Font.footnote.copy(color = Wain.secondary, lineHeight = 20.sp),
        )
    }
}
