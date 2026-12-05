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
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Error
import androidx.compose.material.icons.filled.ExpandMore
import androidx.compose.material.icons.outlined.Cloud
import androidx.compose.material.icons.outlined.Schedule
import androidx.compose.material3.CircularProgressIndicator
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
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.wainhq.wain.model.CloudMachine
import com.wainhq.wain.model.CloudNotice
import com.wainhq.wain.model.CloudText
import com.wainhq.wain.model.Picks
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.model.TurnPrompt
import com.wainhq.wain.store.CloudStart
import com.wainhq.wain.store.loadCloudMachines
import com.wainhq.wain.store.runCloudStart
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

// Wain Cloud's screens on the phone (#256): a task's start in steps, the header's machine line
// and its sheet, and the notice a saved or deleted task carries. Paper's "Cloud 3 · Cloud
// machines" group on "Android — tabs". iOS's CloudViews.swift.

/** An org's badge colours, by `CloudText.badgeIndex`: the desktop's mention, command and add accents, violet, pink, cyan. */
private val orgBadges = listOf(0xFF0077C7, 0xFFBD8200, 0xFF009A5D, 0xFF8B5CF6, 0xFFEC4899, 0xFF0891B2).map { Color(it) }

/** An org's square: its first letter on the colour the desktop's `badgeOf` picks for it. */
@Composable
fun OrgBadge(id: String, name: String, side: Dp) {
    Box(Modifier.size(side).clip(RoundedCornerShape(side * 0.27f)).background(orgBadges[CloudText.badgeIndex(id)]), contentAlignment = Alignment.Center) {
        Text(name.take(1).uppercase(), style = Wain.Font.body.copy(color = Wain.onColor, fontWeight = FontWeight.SemiBold, fontSize = (side.value * 0.42f).sp))
    }
}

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
    Column(Modifier.fillMaxSize().background(Wain.page).statusBarsPadding().navigationBarsPadding().imePadding()) {
        Row(Modifier.fillMaxWidth().height(56.dp).padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconButton(back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back", tint = Wain.text) }
            Column(Modifier.weight(1f)) {
                Text(start.title.ifEmpty { "Untitled" }, style = Wain.Font.headline, maxLines = 1, overflow = TextOverflow.Ellipsis)
                CloudLine(if (failed) "Couldn't start" else "Starting", failed)
            }
        }
        Column(Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 12.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp)) {
            MaxWidth {
                Column(horizontalAlignment = Alignment.End, verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    UserBubble(TurnPrompt(start.prompt, null, emptyList()))
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                        Icon(Icons.Outlined.Schedule, null, Modifier.size(12.dp), tint = Wain.tertiary)
                        Text("Sends once ${Picks.agentLabels[start.harness] ?: start.harness} starts", style = Wain.Font.footnote.copy(fontSize = 12.sp, color = Wain.tertiary))
                    }
                }
            }
            MaxWidth { CloudSteps(start) }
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

/** "Cloud · Awake" under a task's title, with the chevron that says it opens. */
@Composable
fun CloudLine(word: String, failed: Boolean = false, modifier: Modifier = Modifier) {
    val tint = if (failed) Wain.destructive else Wain.tertiary
    Row(modifier.semantics(mergeDescendants = true) { contentDescription = "Cloud, $word" }, verticalAlignment = Alignment.CenterVertically) {
        Icon(Icons.Outlined.Cloud, null, Modifier.size(12.dp), tint = tint)
        Text(" Cloud · $word", style = Wain.Font.footnote.copy(color = tint), maxLines = 1)
        Icon(Icons.Filled.ExpandMore, null, Modifier.size(14.dp), tint = tint)
    }
}

/** The machine behind a Cloud task: its size and who pays, its state, and the time awake and cost so far, counted on each second. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun CloudMachineSheet(machine: String, parent: String?, dismiss: () -> Unit) {
    val store = LocalStore.current
    LaunchedEffect(machine) { store.loadCloudMachines(parent) }
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) { while (true) { delay(1000); now = System.currentTimeMillis() } }
    val m = store.cloud.machines[machine]
    val word = CloudText.state(m, store.cloud.waking[machine])
    ModalBottomSheet(dismiss, sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true), containerColor = Wain.page,
        shape = RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp)) {
        Column(Modifier.fillMaxWidth().navigationBarsPadding().padding(bottom = 16.dp)) {
            Text("Machine", Modifier.padding(start = 24.dp, end = 24.dp, top = 4.dp, bottom = 16.dp), style = TitleStyle())
            Row(Modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 12.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                Icon(Icons.Outlined.Cloud, null, Modifier.size(24.dp), tint = Wain.text)
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(listOfNotNull("Cloud", CloudText.sizeName(m?.size, store.cloud.state?.sizes.orEmpty())).joinToString(" · "), style = Wain.Font.body)
                    m?.org?.let { org ->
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
            Spacer(Modifier.height(8.dp))
            Text("It pauses when idle, and wakes when you send.", Modifier.padding(horizontal = 24.dp),
                style = Wain.Font.footnote.copy(fontSize = 12.sp, color = Wain.tertiary))
        }
    }
}

@Composable
private fun dot(m: CloudMachine?): Color =
    when {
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
