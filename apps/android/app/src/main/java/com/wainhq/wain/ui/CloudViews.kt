package com.wainhq.wain.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.outlined.Login
import androidx.compose.material.icons.outlined.Cancel
import androidx.compose.material.icons.outlined.Info
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Error
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.outlined.Cloud
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.TextButton
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.runtime.withFrameNanos
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.heightIn
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.wainhq.wain.model.CloudAccount
import com.wainhq.wain.model.CloudMachine
import com.wainhq.wain.model.CloudNotice
import com.wainhq.wain.model.CloudText
import com.wainhq.wain.model.Picks
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.model.TurnPrompt
import com.wainhq.wain.store.CloudReplyPhase
import com.wainhq.wain.store.CloudStart
import com.wainhq.wain.store.declineCloudSignIn
import com.wainhq.wain.store.loadCloudAccounts
import com.wainhq.wain.store.loadCloudMachines
import com.wainhq.wain.store.pauseCloudTask
import com.wainhq.wain.store.runCloudStart
import com.wainhq.wain.store.startCloudSignIn
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

// Wain Cloud's screens on the phone (#256): a task's start in steps, the header's machine line
// and its sheet, and the notice a saved or deleted task carries. Paper's "Cloud 3 · Cloud
// machines" group on "Android — tabs". iOS's CloudViews.swift.

/**
 * A Cloud task from Start until it lands on its machine: the reader's words waiting, the steps,
 * and why a failed one failed with Retry. Swapped for the task's chat once there.
 */
@Composable
fun CloudStartScreen(id: String, back: () -> Unit, landed: (SessionKey) -> Unit) {
    val store = LocalStore.current
    val start = store.cloud.starts[id]
    if (start == null) {
        LaunchedEffect(Unit) { back() }
        return
    }
    LaunchedEffect(start.landed) {
        val key = start.landed ?: return@LaunchedEffect
        // Words typed while it started go with it, into the chat's own composer.
        val held = SessionKey(start.server, id)
        store.drafts.remove(held)?.let { store.drafts[key] = it }
        landed(key)
    }
    val failed = start.failure != null
    val context = LocalContext.current
    // Use an API key's paste sheet, for the agent the card asks about.
    var adding by remember { mutableStateOf<CloudAccount?>(null) }
    val agent = Picks.agentLabels[start.harness] ?: start.harness
    val name = CloudText.signInName(start.harness) ?: agent
    val scroll = rememberScrollState()
    // At large text the card lands below the steps, out of sight; it is what the reader must act on.
    val needed = start.signIn == CloudStart.SignIn.Needed
    LaunchedEffect(needed) {
        if (!needed) return@LaunchedEffect
        withFrameNanos {}
        scroll.animateScrollTo(scroll.maxValue)
    }
    Column(Modifier.fillMaxSize().background(Wain.page).statusBarsPadding().navigationBarsPadding().imePadding()) {
        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back", tint = Wain.text) }
            Column(Modifier.weight(1f)) {
                Text(start.title.ifEmpty { "Untitled" }, style = Wain.Font.headline, maxLines = 1, overflow = TextOverflow.Ellipsis)
                CloudLine(if (failed) "Couldn't start" else "Starting", failed, boat = start.host == "boat")
            }
        }
        Column(Modifier.weight(1f).verticalScroll(scroll).padding(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp)) {
            MaxWidth {
                Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    UserBubble(TurnPrompt(start.prompt, null, emptyList()))
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        Icon(Icons.Outlined.Schedule, null, Modifier.size(12.dp), tint = Wain.tertiary)
                        Text(if (start.signIn == null) "Sends once $agent starts" else "Sends once you sign in to $name", style = Wain.Font.footnote.copy(fontSize = 12.sp, color = Wain.tertiary))
                    }
                }
            }
            MaxWidth { CloudSteps(start) }
            when (start.signIn) {
                CloudStart.SignIn.Declined -> MaxWidth { NotSignedIn(name) }
                CloudStart.SignIn.Needed, CloudStart.SignIn.SigningIn -> MaxWidth {
                    SignInCard(
                        start, name,
                        signIn = { store.scope.launch { store.startCloudSignIn(start)?.let { open(context, it) } } },
                        useKey = {
                            store.scope.launch {
                                runCatching { store.loadCloudAccounts(start.server) }
                                    .onSuccess { adding = store.cloud.accounts?.firstOrNull { it.agent == start.harness } }
                                    .onFailure { start.signInError = it.message }
                            }
                        },
                        decline = { store.declineCloudSignIn(start) },
                    )
                }
                null -> {}
            }
            start.failure?.let { line ->
                MaxWidth {
                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            Icon(Icons.Filled.Error, null, Modifier.size(18.dp), tint = Wain.destructive)
                            Text("Couldn't start: ${sentence(line)}", style = Wain.Font.subhead)
                        }
                        Text("Retry", Modifier.padding(start = 28.dp).clip(CircleShape).background(Wain.primary)
                            .clickable { store.scope.launch { store.runCloudStart(start) } }.padding(horizontal = 20.dp, vertical = 10.dp),
                            style = Wain.Font.footnoteStrong.copy(fontSize = 14.sp, color = Wain.onPrimary))
                    }
                }
            }
        }
        Box(Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
            Composer(SessionKey(start.server, id), "Queue a message", busy = false, sending = false, canSend = false, send = {})
        }
    }
    adding?.let { account ->
        CloudKeySheet(account, start.server, saved = { store.scope.launch { store.runCloudStart(start) } }) { adding = null }
    }
}

/**
 * Sign in to Claude (or Codex), under a Cloud task's held message (#257): its agent on the machine has
 * no key and isn't signed in. Sign in runs the agent's own login in the task's terminal, full screen; Use
 * an API key adds one to the Vault; × leaves the message waiting. The secret card's shape: Paper's
 * "Cloud 4 · Agent sign-in", board 3.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun SignInCard(start: CloudStart, name: String, signIn: () -> Unit, useKey: () -> Unit, decline: () -> Unit) {
    // At 200% the two buttons stack full width, as the board draws them.
    val big = LocalDensity.current.fontScale >= 1.6f
    val label = Wain.Font.subhead.copy(fontSize = 14.sp, lineHeight = 18.sp, fontWeight = FontWeight.Medium)
    Column(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.xl)).background(Wain.page)
            .border(1.dp, Wain.hairline, RoundedCornerShape(Wain.Radius.xl)).padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 16.dp),
        verticalArrangement = Arrangement.spacedBy(18.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                Row(Modifier.weight(1f), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Icon(Icons.AutoMirrored.Outlined.Login, null, Modifier.size(18.dp), tint = Wain.text)
                    Text("Sign in to $name", Modifier.semantics { heading() }, style = Wain.Font.body.copy(fontWeight = FontWeight.Medium))
                }
                Box(Modifier.size(40.dp).clip(CircleShape).clickable(onClick = decline).semantics { contentDescription = "Don't sign in" }, Alignment.Center) {
                    Icon(Icons.Filled.Close, null, Modifier.size(18.dp), tint = Wain.secondary)
                }
            }
            Text(CloudText.signInBody(start.harness), style = Wain.Font.subhead.copy(fontSize = 14.sp, color = Wain.secondary))
            if (start.harness == "codex") Row(
                Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.md)).background(Wain.card).padding(10.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(Icons.Outlined.Info, null, Modifier.size(16.dp), tint = Wain.secondary)
                Text(CloudText.DEVICE_CODE, style = Wain.Font.footnote.copy(color = Wain.secondary))
            }
            start.signInError?.let { Text(sentence(it), style = Wain.Font.footnote.copy(color = Wain.destructive)) }
        }
        val signInButton: @Composable (Modifier) -> Unit = { m ->
            Row(
                m.heightIn(min = 40.dp).clip(CircleShape).background(Wain.text).clickable(onClick = signIn).padding(start = 16.dp, end = 24.dp, top = 10.dp, bottom = 10.dp),
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
            ) {
                Icon(Icons.AutoMirrored.Outlined.Login, null, Modifier.size(18.dp), tint = Wain.page)
                Text("Sign in with ${if (start.harness == "codex") "ChatGPT" else name}", style = label.copy(color = Wain.page))
            }
        }
        val keyButton: @Composable (Modifier) -> Unit = { m ->
            Box(
                m.heightIn(min = 40.dp).clip(CircleShape).border(1.dp, Wain.tertiary, CircleShape).clickable(onClick = useKey).padding(horizontal = 20.dp, vertical = 10.dp),
                Alignment.Center,
            ) { Text("Use an API key", style = label) }
        }
        if (big) Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            signInButton(Modifier.fillMaxWidth())
            keyButton(Modifier.fillMaxWidth())
        } else FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            signInButton(Modifier)
            keyButton(Modifier)
        }
    }
}

/** The card's ×: one quiet line, the message still waiting above it. */
@Composable
private fun NotSignedIn(name: String) {
    Row(Modifier.semantics(mergeDescendants = true) {}, verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
        Icon(Icons.Outlined.Cancel, null, Modifier.size(14.dp), tint = Wain.tertiary)
        Text("Not signed in to $name", style = Wain.Font.footnote.copy(color = Wain.tertiary))
    }
}

/** Under a Cloud task's first turn once its agent signed in on the machine (#257). Says nothing of the sign-in itself. */
@Composable
fun SignedInLine(harness: String) {
    val name = CloudText.signInName(harness) ?: Picks.agentLabels[harness] ?: harness
    Row(
        Modifier.fillMaxWidth().semantics(mergeDescendants = true) {},
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.CenterHorizontally),
    ) {
        Icon(Icons.AutoMirrored.Outlined.Login, null, Modifier.size(13.dp), tint = Wain.tertiary)
        Text("Signed in to $name · kept on this machine", style = Wain.Font.footnote.copy(color = Wain.tertiary), textAlign = TextAlign.Center)
    }
}

/** The start's three steps: done with how long it took, the one running, the ones to come. */
@Composable
fun CloudSteps(start: CloudStart) {
    Column(Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.tile)).background(Wain.card).padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp)) {
        for (step in CloudStart.Step.entries) {
            val state = start.state(step)
            val words = when (state) {
                CloudStart.StepState.Done -> "Done"
                CloudStart.StepState.Running -> "In progress"
                CloudStart.StepState.Failed -> "Failed"
                CloudStart.StepState.Waiting -> "Waiting"
            }
            Row(Modifier.semantics(mergeDescendants = true) { contentDescription = "${start.label(step)}, $words" },
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Box(Modifier.size(16.dp), contentAlignment = Alignment.Center) {
                    when (state) {
                        CloudStart.StepState.Done -> Icon(Icons.Filled.Check, null, Modifier.size(16.dp), tint = Wain.add)
                        CloudStart.StepState.Running -> CircularProgressIndicator(Modifier.size(14.dp), color = Wain.text, strokeWidth = 2.dp)
                        CloudStart.StepState.Failed -> Icon(Icons.Filled.Close, null, Modifier.size(16.dp), tint = Wain.destructive)
                        CloudStart.StepState.Waiting -> Box(Modifier.size(12.dp).border(1.5.dp, Wain.tertiary, CircleShape))
                    }
                }
                val active = state == CloudStart.StepState.Running || state == CloudStart.StepState.Failed
                Text(start.label(step), Modifier.weight(1f), style = Wain.Font.subhead.copy(
                    fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal,
                    color = when (state) { CloudStart.StepState.Done -> Wain.secondary; CloudStart.StepState.Waiting -> Wain.tertiary; else -> Wain.text },
                ))
                if (state == CloudStart.StepState.Done) start.took[step]?.let {
                    Text(CloudText.duration(it), style = Wain.Font.footnote.copy(color = Wain.tertiary))
                }
            }
        }
    }
}

/** "Cloud · Awake" under a task's title, or "Your Boat · Awake" on the reader's own Boat, with the chevron that says it opens. */
@Composable
fun CloudLine(word: String, failed: Boolean = false, boat: Boolean = false, modifier: Modifier = Modifier) {
    val tint = if (failed) Wain.destructive else Wain.tertiary
    val name = if (boat) "Your Boat" else "Cloud"
    Row(modifier.semantics(mergeDescendants = true) { contentDescription = "$name, $word" }, verticalAlignment = Alignment.CenterVertically) {
        if (boat) Glyph24(12.dp) { boatGlyph(tint) } else Icon(Icons.Outlined.Cloud, null, Modifier.size(12.dp), tint = tint)
        Text(" $name · $word", style = Wain.Font.footnote.copy(color = tint), maxLines = 1)
        Icon(Icons.Filled.ExpandMore, null, Modifier.size(14.dp), tint = tint)
    }
}

/** The machine behind a Cloud task: its size and who pays, its state, and the time awake and cost so far, counted on each second. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CloudMachineSheet(machine: String, key: SessionKey, dismiss: () -> Unit) {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    var confirm by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf(false) }
    var changing by remember { mutableStateOf(false) }
    val phase = store.cloud.pauses[key.server]
    val busy = store.items[key]?.busy == true || store.cloud.replies[key]?.phase == CloudReplyPhase.Dispatching
    fun act(action: String) {
        failed = false
        changing = true
        scope.launch {
            try {
                store.pauseCloudTask(key, action)
                if (action != "cancel" && action != "retry") dismiss()
            } catch (e: kotlinx.coroutines.CancellationException) {
                throw e
            } catch (_: Exception) {
                failed = true
            } finally {
                changing = false
            }
        }
    }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) { while (true) { delay(1000); now = System.currentTimeMillis() } }
    val m = store.cloud.machines[machine]
    val word = CloudText.state(m, store.cloud.waking[machine])
    val boat = m?.host == "boat"
    ModalBottomSheet(dismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Wain.page,
        shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)) {
        Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).navigationBarsPadding().padding(bottom = 16.dp)) {
            Text("Machine", Modifier.padding(start = 24.dp, end = 24.dp, top = 4.dp, bottom = 16.dp), style = TitleStyle())
            Column(Modifier.padding(horizontal = 16.dp).clip(RoundedCornerShape(Wain.Radius.tile)).background(Wain.raised)) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                if (boat) Glyph24 { boatGlyph(Wain.text) } else Icon(Icons.Outlined.Cloud, null, Modifier.size(24.dp), tint = Wain.text)
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(listOfNotNull(if (boat) "Your Boat" else "Cloud", CloudText.sizeName(m?.size, store.cloud.state?.sizes.orEmpty())).joinToString(" · "),
                        style = Wain.Font.body)
                    // Boat bills a task on the reader's own Boat; no org pays for it.
                    if (boat) Text(CloudText.BILLED_BY_BOAT, style = Wain.Font.footnote.copy(color = Wain.secondary))
                    else m?.org?.let { org ->
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            OrgBadge(org.id, org.name, 16.dp)
                            Text("${org.name} pays", style = Wain.Font.footnote.copy(color = Wain.secondary))
                        }
                    }
                }
            }
            Row(Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                Box(Modifier.width(24.dp), contentAlignment = Alignment.Center) { Box(Modifier.size(9.dp).clip(CircleShape).background(dot(m))) }
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(word, style = Wain.Font.body)
                    m?.let { Text(CloudText.spend(it, store.cloud.machinesRead, now), style = Wain.Font.footnote.copy(color = Wain.secondary)) }
                }
            }
            }
            Column(Modifier.padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (m?.host == "cloud" && m.phase == "awake" && m.state != "starting") {
                    when (phase) {
                        "pausing" -> Text("Pausing…", Modifier.semantics { liveRegion = LiveRegionMode.Polite }, style = Wain.Font.body)
                        "scheduled" -> TextButton(onClick = { act("cancel") }, enabled = !changing, modifier = Modifier.heightIn(min = 48.dp)) {
                            Text("Cancel scheduled pause")
                        }
                        else -> {
                            if (failed || phase == "failed") Text("Couldn’t pause the Cloud machine.",
                                Modifier.semantics { liveRegion = LiveRegionMode.Assertive }, style = Wain.Font.body.copy(color = Wain.destructive))
                            val label = if (phase == "failed") "Retry pause" else if (busy) "Pause after this reply" else "Pause now"
                            Text(label, Modifier.fillMaxWidth().heightIn(min = 48.dp)
                                .clip(RoundedCornerShape(Wain.Radius.sm)).background(Wain.primary)
                                .clickable(enabled = !changing) { act(if (phase == "failed") "retry" else if (busy) "after_reply" else "now") }
                                .padding(12.dp), style = Wain.Font.body.copy(color = Wain.onPrimary, fontWeight = FontWeight.SemiBold))
                            if (busy && phase != "failed") {
                                Text("Finish this reply, then pause before starting another turn.", style = Wain.Font.footnote.copy(color = Wain.secondary))
                                TextButton(onClick = { confirm = true }, enabled = !changing, modifier = Modifier.heightIn(min = 48.dp)) {
                                    Text("Stop and pause now", color = Wain.destructive)
                                }
                            }
                        }
                    }
                    Text("Machines are billed only while awake. They pause after 10 idle minutes.", style = Wain.Font.footnote.copy(color = Wain.secondary))
                } else if (m?.host == "cloud" && m.phase == "paused" && m.pausedFor != "no_credit") {
                    Text("Cloud machine paused", style = Wain.Font.body.copy(fontWeight = FontWeight.SemiBold))
                    Text("Billing is paused. Send a message to wake it.", style = Wain.Font.footnote.copy(color = Wain.secondary))
                } else if (boat) {
                    Text("It pauses when idle, and wakes when you send.", style = Wain.Font.footnote.copy(color = Wain.secondary))
                }
            }
        }
    }
    if (confirm) {
        val safe = remember { FocusRequester() }
        AlertDialog(
            onDismissRequest = { confirm = false },
            title = { Text("Stop and pause now?") },
            text = { Text("This interrupts the current reply. Your conversation and files on the machine are kept.") },
            dismissButton = {
                TextButton(onClick = { confirm = false }, modifier = Modifier.focusRequester(safe).heightIn(min = 48.dp)) { Text("Keep working") }
                LaunchedEffect(Unit) { safe.requestFocus() }
            },
            confirmButton = {
                TextButton(onClick = { confirm = false; act("stop") }, modifier = Modifier.heightIn(min = 48.dp)) {
                    Text("Stop and pause now", color = Wain.destructive)
                }
            },
        )
    }
}

@Composable
private fun dot(m: CloudMachine?): Color =
    when {
        m?.unreachable != null && m.phase != "deleted" -> Wain.destructive
        m?.phase == "awake" -> Wain.add
        m?.phase == "deleted" -> Wain.destructive
        m?.phase == "paused" && m.pausedFor == "no_credit" -> Wain.mark
        else -> Wain.dim
    }

/** A saved task's deletion date, yellow, or a deleted one's line, grey, above where the composer was. */
@Composable
fun CloudNoticeCard(notice: CloudNotice) {
    Row(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(Wain.Radius.tile))
            .background(if (notice.deleted) Wain.card else Wain.mark.copy(alpha = 0.16f)).padding(horizontal = 14.dp, vertical = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(Icons.Filled.Error, null, Modifier.size(18.dp), tint = if (notice.deleted) Wain.tertiary else Wain.mark)
        Text(notice.line, style = Wain.Font.subhead)
    }
}
