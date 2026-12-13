package com.wainhq.wain.ui

import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.background
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.DarkMode
import androidx.compose.material.icons.outlined.Keyboard
import androidx.compose.material.icons.automirrored.filled.ArrowForward
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.ChevronLeft
import androidx.compose.material.icons.filled.ChevronRight
import androidx.compose.material.icons.filled.ErrorOutline
import androidx.compose.material.icons.filled.Schedule
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.outlined.Mic
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Icon
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.disabled
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.invisibleToUser
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.wainhq.wain.model.Assist
import com.wainhq.wain.model.CloudText
import com.wainhq.wain.model.Model
import com.wainhq.wain.model.Picks
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.store.AgentPick
import com.wainhq.wain.store.CloudReply
import com.wainhq.wain.store.CloudReplyPhase
import com.wainhq.wain.store.CloudRecoveryStatus
import com.wainhq.wain.store.botSend
import com.wainhq.wain.store.cloudMachine
import com.wainhq.wain.store.offline
import com.wainhq.wain.store.pauseCloudTask
import com.wainhq.wain.store.rememberedModel
import com.wainhq.wain.store.setAutoContinue
import com.wainhq.wain.store.usagePercent
import com.wainhq.wain.store.wake
import com.wainhq.wain.voice.Dictation
import com.wainhq.wain.voice.Dictations
import com.wainhq.wain.wire.CodexApprovalOptions
import com.wainhq.wain.wire.parseDate
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.UUID

/** What the reader moved for the next reply; null keeps the session's own. */
private data class ReplyPicks(val model: String? = null, val effort: String? = null, val stance: String? = null, val fast: Boolean? = null)

/**
 * The reply dock at a session's foot: the composer, with Stop while a turn runs, and under it
 * the session's model and stance for the next reply, each opening This task. ReplyDock.swift.
 */
@Composable
fun ReplyDock(key: SessionKey) {
    val store = LocalStore.current
    val item = store.items[key] ?: return
    val scope = rememberCoroutineScope()
    val haptics = LocalHapticFeedback.current
    // A move to another agent drops picks made for the one it left.
    var picks by remember(key, item.harness) { mutableStateOf(ReplyPicks()) }
    var sendingLocal by remember { mutableStateOf(false) }
    var failed by remember { mutableStateOf<String?>(null) }
    var sheet by remember { mutableStateOf(false) }
    var codexOptions by remember(key) { mutableStateOf<CodexApprovalOptions?>(null) }
    // Tagged with the agent they were read for, so a pick is never judged against the last agent's list.
    var modelsOf by remember { mutableStateOf("" to emptyList<Model>()) }
    var agents by remember { mutableStateOf(emptyList<com.wainhq.wain.model.AgentAvailability>()) }
    val connected = store.serverState[key.server] == ConnState.Connected
    val away = store.offline(key.server)
    // A Cloud task's machine: a send wakes it, so its being down never holds the send.
    val cloud = store.cloudMachine(key.server)
    val machine = cloud?.let { store.cloud.machines[it] }?.takeIf { it.host == "cloud" }
    val active = store.cloud.replies[key]
    val dispatching = active?.phase == CloudReplyPhase.Dispatching
    val saved = store.cloudRecoveryReplies(key)
    val confirmation = store.cloudReplyConfirmation(key)
    val recovery = store.cloudRecoveryReply(key) ?: active?.takeIf {
        it.phase == CloudReplyPhase.WakeFailed || it.phase == CloudReplyPhase.SendFailed
    }
    val reply = if (active?.phase == CloudReplyPhase.Waking) active else recovery ?: active
    val sending = sendingLocal || dispatching || active?.phase == CloudReplyPhase.Sending || active?.phase == CloudReplyPhase.Waking
    val notice = cloud?.let { CloudText.notice(store.cloud.machines[it]) }
    // A Cloud machine that isn't awake: a send wakes it, and the message waits for it.
    val asleep = cloud?.let { store.cloud.machines[it] }?.let { it.phase != "awake" } ?: false
    val draft = store.drafts[key].orEmpty()
    LaunchedEffect(key) { store.restoreCloudReply(key) }
    LaunchedEffect(key, recovery?.id, sending) {
        if (!sending && recovery != null && store.drafts[key].isNullOrEmpty()) store.drafts[key] = recovery.text
    }
    LaunchedEffect(key, connected) {
        if (!connected) return@LaunchedEffect
        while (true) {
            store.reconcileCloudReplies(key)
            delay(2000)
        }
    }
    // The agent and model picked for this reply. Another agent moves the chat: a task in place
    // through `switch_agent`, a bot chat to a new session.
    val pick = store.botState.unsent[key]
    val moving = pick != null && pick.harness != item.harness
    val harness = pick?.harness ?: item.harness
    val models = if (modelsOf.first == harness) modelsOf.second else emptyList()

    LaunchedEffect(key.server, harness, connected) {
        if (connected) modelsOf = harness to store.models(key.server, harness)
    }
    LaunchedEffect(key.server, sheet, connected) {
        if (sheet && connected) agents = store.agents(key.server)
    }

    val modelId = (picks.model ?: pick?.model ?: item.model).let { if (moving) Picks.usableModel(models, it, harness) else it }
    val model = models.firstOrNull { it.id == modelId }
    val effort = picks.effort ?: if (moving) null else item.effort

    fun send(retry: CloudReply? = null) {
        val original = if (retry == null) recovery?.takeIf { it.text == draft.trim() }
            else store.cloudRecoveryReplies(key).find { it.id == retry.id && it.phase != CloudReplyPhase.Unconfirmed }
        if (retry != null && original == null) return
        val keepsComposer = retry != null && retry.id != recovery?.id
        val text = original?.text ?: draft.trim()
        // An edited send supersedes the ordinary failure it no longer matches.
        if (retry == null && original == null && recovery != null) {
            if (recovery.attempted != true) store.resolveCloudReplyFailure(key, recovery.id)
            else store.recordCloudReplyFailure(key, recovery.copy(detached = true))
        }
        // Spoken words still on their way would land after this send, as a reply of their own.
        if (text.isEmpty() || sending || (!connected && cloud == null) || Dictations.state(key) != Dictation.Idle) return
        failed = null
        val cloudReply = original ?: if (store.bot(key) == null && (machine != null || saved.isNotEmpty())) {
            CloudReply(UUID.randomUUID().toString(), text, CloudReplyPhase.Sending, createdAt = System.currentTimeMillis(), attempted = false)
        } else null
        if (cloudReply != null) {
            if (!store.saveCloudReply(key, cloudReply.copy(phase = CloudReplyPhase.Sending))) {
                store.saveCloudReply(key, cloudReply.copy(phase = CloudReplyPhase.SendFailed))
                failed = "Couldn’t save your draft."
                return
            }
        } else sendingLocal = true
        (if (cloudReply != null) store.scope else scope).launch {
            // Effort goes only where the reader moved it, coerced to a rung the model has.
            val moved = picks.model != null || picks.effort != null || pick != null
            val level = if (moved) model?.let { Picks.usableEffort(it, effort) } ?: effort else null
            val chosen = if (moving) modelId else picks.model ?: pick?.model
            val ok = if (store.bot(key) != null) {
                store.botSend(key, text, pick?.harness, chosen, level, picks.stance, picks.fast) != null
            } else {
                store.send(key, text, chosen, level, picks.stance, picks.fast, effortMoved = moved, harness = pick?.harness,
                    messageId = cloudReply?.id, needsRetryProof = original?.attempted == true, attachments = original?.attachments.orEmpty())
            }
            sendingLocal = false
            if (ok) {
                haptics.performHapticFeedback(HapticFeedbackType.LongPress)
                // Words typed while the send was out stay.
                if (!keepsComposer && store.drafts[key]?.trim() == text) store.drafts.remove(key)
                if (cloudReply != null) {
                    val current = store.cloud.replies[key]
                    val held = store.queuedCloudReplies(key).find { it.id == cloudReply.id }
                    if (held != null && original != null) store.updateQueuedCloudReply(key, held.id, held.copy(detached = true))
                    else if (held == null) store.confirmCloudReplyFailure(key, cloudReply.id)
                    store.saveCloudReply(key, current?.takeIf { it.didWake && held == null }?.copy(phase = CloudReplyPhase.Sent))
                }
                picks = ReplyPicks()
            } else {
                if (!keepsComposer && cloudReply != null && store.drafts[key]?.trim() == text &&
                    store.cloudRecoveryReplies(key).any { it.id == cloudReply.id && it.phase == CloudReplyPhase.Unconfirmed }) {
                    store.drafts.remove(key)
                }
                failed = store.lastError ?: "The server didn't answer."
                store.lastError = null
            }
        }
    }

    val bot = store.bot(key)
    val approval = item.codexApproval.takeIf { harness == "codex" && !moving }
    val stance = picks.stance ?: when {
        approval?.reviewing == true -> "approveForMe"
        else -> approval?.effective ?: item.permissionMode
    }
    LaunchedEffect(key, harness, sheet) {
        if (harness == "codex" && sheet) codexOptions = store.codexApprovalOptions(key.server, item.cwd)
    }
    fun setReview(choice: Boolean?) {
        scope.launch {
            try {
                store.setCodexApproval(key, choice)
                if (choice != null) picks = picks.copy(stance = null)
            } catch (cancelled: kotlinx.coroutines.CancellationException) {
                throw cancelled
            } catch (error: Exception) {
                failed = error.message
            }
        }
    }
    notice?.let { Box(Modifier.padding(start = 12.dp, end = 12.dp, top = 8.dp)) { CloudNoticeCard(it) } }
    // A deleted task's machine is gone with everything on it: nothing left to send to.
    if (notice?.deleted != true) Column(Modifier.alpha(if (away) 0.4f else 1f)) {
        if (approval?.notice == true) {
            Column(Modifier.padding(horizontal = 12.dp, vertical = 6.dp).fillMaxWidth()
                .clip(RoundedCornerShape(Wain.Radius.lg)).background(Wain.raised).padding(12.dp)) {
                Text("This session switched from Auto to Approve for me.", style = Wain.Font.body)
                androidx.compose.material3.TextButton(
                    onClick = { setReview(false) }, enabled = !item.busy && codexOptions?.allows("auto") != false,
                ) { Text("Switch to Auto") }
                androidx.compose.material3.TextButton(onClick = { setReview(null) }) { Text("Close") }
            }
        }
        if (moving) Row(Modifier.padding(start = 20.dp, end = 20.dp, top = 8.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            AgentMark(harness, 13.dp)
            Text(
                "Your next message goes to ${Picks.agentLabels[harness] ?: harness}",
                style = Wain.Font.footnote.copy(fontWeight = FontWeight.Medium),
                maxLines = 1, overflow = TextOverflow.Ellipsis,
            )
        }
        else item.continueAt?.let { at ->
            AutoContinue(at, item.continueOff == true, item.cut != null) {
                haptics.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                store.setAutoContinue(key, it)
            }
        }
        failed?.takeIf { machine == null }?.let {
            Text("Couldn't send. ${sentence(it)}", Modifier.padding(start = 20.dp, end = 20.dp, top = 8.dp).clickable { failed = null },
                style = Wain.Font.footnote.copy(color = Wain.destructive))
        }
        CloudSavedReplyCard(if (recovery == null) saved else emptyList(), confirmation, sending, active?.id,
            retry = { send(it) }, check = { store.checkCloudReply(key, it) }, focusComposer = { ComposerFocus.key = key })
        if ((saved.isEmpty() || recovery != null) && machine != null) {
            val pause = store.cloud.pauses[key.server]
            val status = when {
                reply?.phase == CloudReplyPhase.Waking -> CloudReplyStatus(
                    if (machine.phase == "saved") "Restoring Cloud machine…" else "Waking Cloud machine…",
                    "Your message will send when the machine is ready.", working = true)
                reply?.phase == CloudReplyPhase.WakeFailed -> CloudReplyStatus("Couldn’t wake the Cloud machine", "Your draft is still here.", "Retry")
                reply?.phase == CloudReplyPhase.SendFailed -> CloudReplyStatus("Couldn’t send your message", "Your draft is still here.", "Retry")
                pause == "scheduled" -> CloudReplyStatus("Pause scheduled",
                    "This reply will finish before the machine pauses. Queued messages will wait.", "Cancel scheduled pause")
                pause == "pausing" -> CloudReplyStatus("Pausing…", working = true)
                machine.phase == "paused" && machine.pausedFor != "no_credit" -> CloudReplyStatus(
                    "Cloud machine paused", "Your conversation and machine are kept. Send a message to wake it.")
                reply?.phase == CloudReplyPhase.Sent || confirmation != null -> CloudReplyStatus("Sent")
                else -> null
            }
            if (status != null) CloudReplyCard(status) {
                if (status.action == "Retry") recovery?.let { send(retry = it) }
                else scope.launch {
                    try { store.pauseCloudTask(key, "cancel") }
                    catch (e: kotlinx.coroutines.CancellationException) { throw e }
                    catch (_: Exception) { failed = "Couldn’t cancel the scheduled pause." }
                }
            }
        }
        // Compact-first (#515): announced once per transition from the store,
        // focus untouched. The dock line below is decorative beside it. The
        // live region stays mounted while an announcement is current, keyed
        // so a repeated phrase still speaks.
        store.compactAnnouncement?.let { (id, text) ->
            androidx.compose.runtime.key(id) {
                Box(
                    Modifier.size(0.dp).semantics {
                        liveRegion = LiveRegionMode.Polite
                        contentDescription = text
                    },
                )
            }
        }
        store.compactPhases[key]?.let { phase ->
            Row(
                Modifier.padding(start = 20.dp, end = 20.dp, top = 8.dp).semantics { invisibleToUser() },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Orb(OrbKind.Working, size = 16.dp)
                Text(phase.text, style = Wain.Font.footnote.copy(color = Wain.secondary), maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
        }
        val focus = ComposerFocus.key == key
        LaunchedEffect(focus) { if (focus) ComposerFocus.key = null }
        Composer(
            draft = key,
            placeholder = if (asleep) "Reply…" else bot?.let { "Message ${it.name}" } ?: "Message",
            busy = item.busy || dispatching,
            sending = sending,
            canSend = (connected || cloud != null) && !sending,
            send = { send() },
            stop = { store.interrupt(key) },
            focus = focus,
            assist = AssistSource(key.server, item.cwd, harness, files = bot == null),
            wakeOnSend = asleep && machine != null,
        ) {
            ComposerChip(
                model?.label ?: modelId.ifEmpty { Picks.agentLabels[harness] ?: harness },
                effort?.let { Picks.effortLabels[it] ?: it },
                store.usagePercent(key, harness),
            ) { sheet = true }
            if (Picks.offersStances(harness)) ComposerChip(Picks.stanceLabel(stance)) { sheet = true }
        }
    }

    // The agents up on the machine, and always the session's own, so a pick can be taken back.
    val choices = agents.filter { it.available }.map { it.harness }.let { up -> if (item.harness in up) up else listOf(item.harness) + up }
    val context = LocalContext.current
    if (sheet) ThisTaskSheet(harness, item.harness, item.busy, choices, models, modelId, effort,
        stance, picks.fast ?: item.fast ?: false, codexOptions,
        onAgent = { to ->
            // Back on its own agent is no move; another starts on the model last started a task on here.
            if (to == item.harness) store.botState.unsent.remove(key)
            else store.botState.unsent[key] = AgentPick(to, rememberedModel(context, to))
            picks = picks.copy(model = null, effort = null)
        },
        onModel = { picks = picks.copy(model = it, effort = null) },
        onEffort = { picks = picks.copy(effort = it) }, onStance = { mode ->
            if (!moving && harness == "codex" && (mode == "auto" || mode == "approveForMe")) {
                setReview(mode == "approveForMe")
            } else picks = picks.copy(stance = mode)
        },
        onFast = { picks = picks.copy(fast = it) }) { sheet = false }
}

private data class CloudReplyStatus(val title: String, val detail: String? = null, val action: String? = null, val working: Boolean = false)

@Composable
private fun CloudReplyCard(status: CloudReplyStatus, act: () -> Unit) {
    val failure = status.action == "Retry"
    Row(Modifier.padding(horizontal = 12.dp).fillMaxWidth()
        .clip(RoundedCornerShape(Wain.Radius.tile)).background(Wain.card).padding(horizontal = 13.dp, vertical = 11.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        if (status.working) CircularProgressIndicator(Modifier.size(18.dp), color = Wain.secondary, strokeWidth = 2.dp)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Column(Modifier.semantics { liveRegion = if (failure) LiveRegionMode.Assertive else LiveRegionMode.Polite }) {
                Text(status.title, style = Wain.Font.body.copy(fontWeight = FontWeight.SemiBold))
                status.detail?.let { Text(it, style = Wain.Font.body.copy(color = Wain.secondary)) }
            }
            status.action?.let {
                TextButton(onClick = act, modifier = Modifier.heightIn(min = 48.dp)
                    .semantics { contentDescription = if (failure) "Retry sending message" else it }) { Text(it) }
            }
        }
    }
}

@Composable
private fun CloudSavedReplyCard(
    replies: List<CloudReply>,
    confirmation: CloudReply?,
    sending: Boolean,
    sendingId: String?,
    retry: (CloudReply) -> Unit,
    check: suspend (String) -> CloudRecoveryStatus,
    focusComposer: () -> Unit,
) {
    var selected by remember { mutableStateOf(replies.firstOrNull()?.id) }
    var previous by remember { mutableStateOf(emptyList<String>()) }
    var focused by remember { mutableStateOf<String?>(null) }
    var checking by remember { mutableStateOf<String?>(null) }
    var feedback by remember { mutableStateOf<Pair<String, String>?>(null) }
    val headingFocus = remember { FocusRequester() }
    val scope = rememberCoroutineScope()
    val ids = replies.map { it.id }
    val position = ids.indexOf(selected).takeIf { it >= 0 } ?: previous.indexOf(selected).coerceIn(0, replies.lastIndex.coerceAtLeast(0))
    val reply = replies.getOrNull(position)
    LaunchedEffect(ids) {
        if (reply == null) {
            if (previous.isNotEmpty() && focused != null) focusComposer()
        } else {
            val removed = selected != null && selected !in ids
            val navigationRemoved = previous.size > 1 && ids.size == 1 && (focused == "Older" || focused == "Newer")
            if (navigationRemoved || (removed && (focused == "action" || focused == "heading"))) headingFocus.requestFocus()
        }
        selected = reply?.id
        previous = ids
    }
    if (reply == null) return
    val uncertain = reply.phase == CloudReplyPhase.Unconfirmed
    val title = when (reply.phase) {
        CloudReplyPhase.Unconfirmed -> "Delivery unconfirmed"
        CloudReplyPhase.WakeFailed -> "Couldn’t wake the Cloud machine"
        else -> "Couldn’t send your message"
    }
    val time = cloudReplyTime(reply)
    val trackFocus: (String, Boolean) -> Unit = { control, hasFocus ->
        if (hasFocus) focused = control else if (focused == control) focused = null
    }
    if (confirmation != null) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp).semantics { liveRegion = LiveRegionMode.Polite },
            horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(Icons.Filled.Check, null, Modifier.size(16.dp), tint = Wain.add)
            Text("${cloudReplyTime(confirmation)} sent.", style = Wain.Font.footnote.copy(color = Wain.secondary))
        }
    }
    Column(Modifier.padding(horizontal = 12.dp).fillMaxWidth()
        .clip(RoundedCornerShape(13.dp)).background(Wain.card).border(1.dp, Wain.border, RoundedCornerShape(13.dp)).padding(11.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (replies.size > 1) {
            FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween,
                itemVerticalAlignment = Alignment.CenterVertically) {
                Text("Saved message ${position + 1} of ${replies.size}",
                    Modifier.semantics { liveRegion = LiveRegionMode.Polite },
                    style = Wain.Font.footnote.copy(fontWeight = FontWeight.SemiBold))
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    listOf("Older" to (position - 1), "Newer" to (position + 1)).forEach { (label, next) ->
                        val available = next in replies.indices
                        SavedReplyButton(onClick = { if (available) selected = replies[next].id },
                            modifier = Modifier.heightIn(min = 48.dp).onFocusChanged { trackFocus(label, it.hasFocus) }
                                .alpha(if (available) 1f else 0.5f).semantics {
                                    contentDescription = "$label saved message"
                                    if (!available) disabled()
                                }) {
                            if (label == "Older") Icon(Icons.Filled.ChevronLeft, null, Modifier.size(16.dp))
                            Text(label, style = Wain.Font.footnote.copy(fontWeight = FontWeight.SemiBold))
                            if (label == "Newer") Icon(Icons.Filled.ChevronRight, null, Modifier.size(16.dp))
                        }
                    }
                }
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Icon(if (uncertain) Icons.Filled.Schedule else Icons.Filled.ErrorOutline, null, Modifier.size(18.dp),
                tint = if (uncertain) Wain.mark else Wain.destructive)
            Text(title, Modifier.focusRequester(headingFocus).onFocusChanged { trackFocus("heading", it.hasFocus) }
                .focusable().semantics { heading(); liveRegion = LiveRegionMode.Polite },
                style = Wain.Font.body.copy(fontWeight = FontWeight.SemiBold))
        }
        Text(time, Modifier.semantics { liveRegion = LiveRegionMode.Polite }, style = Wain.Font.footnote.copy(color = Wain.secondary))
        Text(if (uncertain) "We couldn’t confirm whether this message was sent." else "Your message is saved.",
            style = Wain.Font.footnote.copy(color = Wain.secondary))
        SelectionContainer {
            Column(Modifier.fillMaxWidth().heightIn(max = 108.dp)
                .background(Wain.well, RoundedCornerShape(8.dp)).border(1.dp, Wain.border, RoundedCornerShape(8.dp))
                .verticalScroll(rememberScrollState()).padding(8.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(reply.text, style = Wain.Font.body)
                reply.attachments.forEach { path -> Text(path.substringAfterLast('/'), style = Wain.Font.footnote) }
            }
        }
        val label = if (uncertain) {
            if (checking == reply.id) "Checking status…" else "Check status"
        } else {
            if (sending && sendingId == reply.id) "Retrying…" else "Retry"
        }
        val unavailable = checking != null || (!uncertain && sending)
        SavedReplyButton(onClick = {
                if (unavailable) return@SavedReplyButton
                if (!uncertain) {
                    retry(reply)
                } else {
                    checking = reply.id
                    feedback = null
                    scope.launch {
                        try {
                            val outcome = check(reply.id)
                            if (outcome == CloudRecoveryStatus.Unconfirmed || outcome == CloudRecoveryStatus.Queued) {
                                feedback = reply.id to "Delivery still unconfirmed. Your message is saved."
                            }
                        } catch (e: kotlinx.coroutines.CancellationException) { throw e }
                        catch (_: Exception) { feedback = reply.id to "Couldn’t check delivery. Try again." }
                        finally { checking = null }
                    }
                }
            }, modifier = Modifier.heightIn(min = 48.dp).onFocusChanged { trackFocus("action", it.hasFocus) }.semantics {
                contentDescription = (if (uncertain) "Check delivery status for " else "Retry ") + time.lowercase()
                if (unavailable) disabled()
            }) {
            if (!uncertain) Icon(Icons.Filled.Refresh, null, Modifier.size(16.dp).padding(end = 2.dp))
            Text(label, style = Wain.Font.footnote.copy(fontWeight = FontWeight.SemiBold))
        }
        feedback?.takeIf { it.first == reply.id }?.let {
            Text(it.second, Modifier.semantics { liveRegion = LiveRegionMode.Polite }, style = Wain.Font.footnote)
        }
    }
}

@Composable
private fun SavedReplyButton(onClick: () -> Unit, modifier: Modifier, content: @Composable androidx.compose.foundation.layout.RowScope.() -> Unit) {
    OutlinedButton(onClick = onClick, modifier = modifier, shape = RoundedCornerShape(8.dp),
        colors = ButtonDefaults.outlinedButtonColors(containerColor = Wain.raised, contentColor = Wain.text),
        border = BorderStroke(1.dp, Wain.border), contentPadding = PaddingValues(horizontal = 11.dp, vertical = 7.dp), content = content)
}

private fun cloudReplyTime(reply: CloudReply): String = reply.createdAt?.let {
    "Message from ${java.text.DateFormat.getTimeInstance(java.text.DateFormat.SHORT).format(java.util.Date(it))}"
} ?: "Saved message"

/**
 * The `continue` the server sends once the usage limit resets, and its switch: Cancel turns it
 * off, and the line stays as the way back on until it goes out. Never holds a send back; any send
 * drops the schedule. `cut` is a restart's resume instead, whose time is only a slot in the
 * restart's stagger. The desktop's `AutoContinueNotice`.
 */
@Composable
private fun AutoContinue(at: String, off: Boolean, cut: Boolean, toggle: (Boolean) -> Unit) {
    val time = parseDate(at)?.let { Assist.resetTime(it) } ?: return
    val edge = Modifier.padding(horizontal = 12.dp)
    if (off) {
        Row(
            edge.fillMaxWidth().heightIn(min = 48.dp).clip(RoundedCornerShape(Wain.Radius.sm)).clickable(onClickLabel = "Turn auto-continue back on") { toggle(true) }
                .padding(start = 16.dp, end = 4.dp, top = 12.dp, bottom = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Box(Modifier.height(20.dp), contentAlignment = Alignment.Center) { Icon(Icons.Filled.PlayArrow, null, Modifier.size(16.dp), tint = Wain.text) }
            Text(if (cut) "Resume" else "Continue when limit resets", style = Wain.Font.pill)
        }
        return
    }
    val line = @Composable { m: Modifier ->
        Row(m, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Box(Modifier.height(20.dp), contentAlignment = Alignment.Center) { Orb(OrbKind.Waiting, 18.dp) }
            Text(if (cut) "Resuming after a restart…" else "Continues automatically at $time", style = Wain.Font.subhead)
        }
    }
    val cancel = @Composable { m: Modifier ->
        Box(m.heightIn(min = 48.dp).clip(RoundedCornerShape(Wain.Radius.sm)).clickable(onClickLabel = "Cancel auto-continue") { toggle(false) },
            contentAlignment = Alignment.CenterStart) { Text("Cancel", style = Wain.Font.pill) }
    }
    // At a large font the words take the width they need and Cancel goes under them.
    if (LocalDensity.current.fontScale >= 1.5f) Column(edge.fillMaxWidth().padding(start = 16.dp, top = 8.dp)) {
        line(Modifier.fillMaxWidth())
        cancel(Modifier.padding(end = 12.dp))
    } else Row(edge.fillMaxWidth().heightIn(min = 48.dp).padding(start = 16.dp, end = 4.dp, top = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        line(Modifier.weight(1f))
        cancel(Modifier.padding(start = 12.dp, end = 4.dp))
    }
}

/**
 * This task: the session's agent, model, effort, fast mode and stance for the next reply, each
 * locked mid-turn where the harness can't carry it onto a queued prompt. Nothing reaches the
 * session until a reply goes out, since `send_msg` (and `switch_agent`) is what carries it.
 * Another agent is held mid-turn, since a move stops the agent running it; the session's own
 * stays open, so a pick made before the turn can be taken back. ReplyDock.swift's `thisTask`.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ThisTaskSheet(
    harness: String, own: String, busy: Boolean, agents: List<String>, models: List<Model>, model: String,
    effort: String?, stance: String, fast: Boolean, codexOptions: CodexApprovalOptions?, onAgent: (String) -> Unit,
    onModel: (String) -> Unit, onEffort: (String) -> Unit, onStance: (String) -> Unit, onFast: (Boolean) -> Unit, dismiss: () -> Unit,
) {
    val picked = models.firstOrNull { it.id == model }
    val effortModel = picked?.takeIf { it.efforts.isNotEmpty() }
    val offersFast = Picks.offersFast(harness, picked)
    val offersStances = Picks.offersStances(harness)
    // One agent is no choice.
    val offersAgents = agents.size > 1
    var library by remember { mutableStateOf(false) }
    ModalBottomSheet(dismiss, containerColor = Wain.card) {
        if (library) {
            ModelLibrary(models, harness) { library = false }
            return@ModalBottomSheet
        }
        Column(Modifier.verticalScroll(rememberScrollState()).padding(start = 20.dp, end = 20.dp, bottom = 32.dp), verticalArrangement = Arrangement.spacedBy(20.dp)) {
            Text("This task", style = Wain.Font.title)
            val locked = { c: String -> Picks.lockedMidTurn(harness, c, busy) }
            if (offersAgents) Section("Agent", false) {
                ChipRow(focus = agents.indexOf(harness)) {
                    items(agents, key = { it }) { a ->
                        val held = locked("agent") && a != own
                        Box(Modifier.alpha(if (held) 0.35f else 1f)) {
                            PickChip(Picks.agentLabels[a] ?: a, a == harness, harness = a) { if (!held && a != harness) onAgent(a) }
                        }
                    }
                }
            }
            Section("Model", locked("model")) {
                ModelChips(models, harness, model, onModel) { library = true }
            }
            effortModel?.let { m ->
                Section("Effort", locked("effort")) {
                    val current = Picks.usableEffort(m, effort)
                    ChipRow(focus = m.efforts.indexOf(current)) {
                        items(m.efforts, key = { it }) { e -> PickChip(Picks.effortLabels[e] ?: e, e == current) { onEffort(e) } }
                    }
                }
            }
            if (offersFast) {
                Row(Modifier.fillMaxWidth().alpha(if (locked("fast")) 0.35f else 1f), verticalAlignment = Alignment.CenterVertically) {
                    Text("Fast mode", Modifier.weight(1f), style = Wain.Font.body)
                    Switch(fast, onFast, enabled = !locked("fast"), colors = SwitchDefaults.colors(
                        checkedTrackColor = Wain.primary, checkedThumbColor = Wain.onPrimary, uncheckedTrackColor = Wain.off,
                        uncheckedThumbColor = Wain.secondary, uncheckedBorderColor = Wain.off))
                }
            }
            if (offersStances) {
                Section("Permissions", locked("stance")) {
                    Column(Modifier.clip(RoundedCornerShape(Wain.Radius.lg)).background(Wain.raised)) {
                        if (harness == "codex") {
                            CodexPermissionRows(stance, codexOptions, onStance, locked("stance"))
                        } else for ((mode, label) in Picks.stances.filter { Picks.honours(harness, it.first) }) {
                            Row(Modifier.fillMaxWidth().clickable { onStance(mode) }.padding(horizontal = 16.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically) {
                                Text(label, Modifier.weight(1f), style = Wain.Font.body)
                                if (mode == Picks.stanceFor(harness, stance)) Icon(Icons.Filled.Check, null, Modifier.size(18.dp), tint = Wain.text)
                            }
                        }
                    }
                }
            }
            val controls = buildList {
                if (offersAgents) add("agent" to "Agent")
                add("model" to "Model")
                if (effortModel != null) add("effort" to "Effort")
                if (offersFast) add("fast" to "Fast mode")
                if (offersStances) add("stance" to "Permissions")
            }
            val lockedNames = controls.filter { locked(it.first) }
            if (busy && lockedNames.isNotEmpty()) {
                Text(
                    if (lockedNames.size == controls.size) "These can change once this turn ends."
                    else "${lockedNames.joinToString(" and ") { it.second }} can change once this turn ends. The rest go with your next message.",
                    style = Wain.Font.footnote.copy(color = Wain.tertiary),
                )
            }
        }
    }
}

/**
 * Where the dock stands for a sleeping session (#396): its history reads as usual, and waking
 * is the one control that changes that.
 */
@Composable
fun AsleepBar(key: SessionKey) {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    Row(
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp)
            .clip(RoundedCornerShape(Wain.Radius.md)).background(Wain.card).border(1.dp, Wain.border, RoundedCornerShape(Wain.Radius.md))
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(Icons.Outlined.DarkMode, null, Modifier.size(16.dp), tint = Wain.tertiary)
        Text(
            "This session is asleep. Wake it to send a follow-up.",
            style = Wain.Font.footnote.copy(color = Wain.secondary),
            modifier = Modifier.weight(1f),
        )
        TextButton({ scope.launch { store.wake(key) } }) { Text("Wake session", style = Wain.Font.footnoteStrong) }
    }
}

@Composable
private fun Section(title: String, locked: Boolean, content: @Composable () -> Unit) {
    Column(Modifier.alpha(if (locked) 0.35f else 1f), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(title, style = Wain.Font.footnote.copy(color = Wain.tertiary))
        // Locked swallows every touch before the chips see it.
        Box(if (!locked) Modifier else Modifier.pointerInput(Unit) {
            awaitPointerEventScope {
                while (true) awaitPointerEvent(PointerEventPass.Initial).changes.forEach { it.consume() }
            }
        }) { content() }
    }
}
