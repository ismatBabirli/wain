package com.wainhq.wain.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.focusable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.CheckBox
import androidx.compose.material.icons.outlined.CheckBoxOutlineBlank
import androidx.compose.material.icons.outlined.Lock
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.Storage
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.key
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.store.Server
import com.wainhq.wain.wire.jsonOf
import com.wainhq.wain.wire.wireJson
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import java.time.LocalDate
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import kotlinx.serialization.Serializable

// StorageSettings.tsx, restated: the cleanup policy and the preview, machine by machine.

/** The policy, as `cleanup_settings` answers it. Every field defaults, so an older server still decodes. */
@Serializable
data class CleanupSettings(val auto: Boolean = false, val retentionDays: Int = 30)

/** One preview row: a worktree or a cache inside one. */
@Serializable
data class CleanupItem(
    val id: String = "", val kind: String = "", val project: String = "", val name: String = "",
    val path: String = "", val sizeBytes: Long = 0, val removable: Boolean = false,
    val expired: Boolean = false, val reason: String = "",
    val inclusiveSizeBytes: Long? = null, val sizeUnavailable: Boolean = false,
    val identityToken: String? = null, val tool: String? = null,
)

@Serializable
data class CleanupPreview(
    val machine: String = "", val settings: CleanupSettings = CleanupSettings(),
    val items: List<CleanupItem> = emptyList(), val reclaimableBytes: Long = 0, val totalBytes: Long = 0,
    val scannedAt: String = "", val note: String? = null, val generation: String? = null,
)

@Serializable
data class CleanupRemoved(val id: String = "", val name: String = "", val sizeBytes: Long = 0)

@Serializable
data class CleanupSkipped(val id: String = "", val name: String = "", val reason: String = "")

@Serializable
data class CleanupReport(
    val removed: List<CleanupRemoved> = emptyList(), val skipped: List<CleanupSkipped> = emptyList(),
    val freedBytes: Long = 0,
)

fun humanBytes(n: Long): String = when {
    n < 1024 -> "$n B"
    n < 1024 * 1024 -> "%.1f KB".format(n / 1024.0)
    n < 1024L * 1024 * 1024 -> "%.1f MB".format(n / 1024.0 / 1024)
    else -> "%.1f GB".format(n / 1024.0 / 1024 / 1024)
}

@Serializable
private data class CleanupScanStatus(
    val settings: CleanupSettings, val scanning: Boolean, val error: String? = null, val preview: CleanupPreview? = null,
    val reviewAvailable: Boolean = false,
)

private enum class CleanupFilter(val label: String, val emptyTitle: String) {
    All("All", "Nothing to clean up"),
    Worktrees("Worktrees", "No worktrees found"),
    Caches("Build caches", "No build caches found");

    fun includes(item: CleanupItem) = this == All || item.kind == if (this == Worktrees) "worktree" else "buildCache"
}

private data class CleanupReview(
    val machine: String, val generation: String, val filter: CleanupFilter,
    val items: List<CleanupItem>, val rows: List<CleanupItem>, val bytes: Long,
)

/** Storage keeps the chosen host visible when its connection drops. */
@Composable
fun StorageSettings(back: () -> Unit) {
    val store = LocalStore.current
    val machines = store.live
    var picked by remember { mutableStateOf<String?>(null) }
    val server = machines.firstOrNull { it.id == picked }?.id ?: machines.firstOrNull()?.id
    val scans = remember { mutableStateMapOf<String, CleanupScanStatus>() }
    if (server == null) {
        SettingsPage("Storage", back) { Text("No machines connected", style = Wain.Font.body) }
    } else {
        key(server) {
            StorageMachine(server, machines, { picked = it }, scans, back)
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun StorageMachine(
    server: String, machines: List<Server>, pick: (String) -> Unit,
    scans: MutableMap<String, CleanupScanStatus>, back: () -> Unit,
) {
    val store = LocalStore.current
    val connected = store.serverState[server] == ConnState.Connected
    val status = scans[server]
    val preview = status?.preview
    val settings = status?.settings
    val machine = store.name(server)
    val large = LocalDensity.current.fontScale >= 1.35f
    val scope = rememberCoroutineScope()
    var filter by remember { mutableStateOf(CleanupFilter.All) }
    var selected by remember { mutableStateOf(setOf<String>()) }
    var report by remember { mutableStateOf<CleanupReport?>(null) }
    var reviewed by remember { mutableStateOf<CleanupReview?>(null) }
    var daysInput by remember { mutableStateOf<String?>(null) }
    var picking by remember { mutableStateOf(false) }
    var expandingPolicy by remember { mutableStateOf(false) }
    var working by remember { mutableStateOf(false) }
    var legacy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }
    var selectionNotice by remember { mutableStateOf("") }
    var request by remember { mutableStateOf(0) }
    var refreshRequested by remember { mutableStateOf(false) }

    fun reload(start: Boolean) {
        refreshRequested = start
        request++
    }

    fun apply(next: CleanupScanStatus) {
        val previous = scans[server]?.preview
        val nextPreview = next.preview
        if (nextPreview != null && nextPreview.scannedAt != previous?.scannedAt) {
            val before = previous?.items.orEmpty().associateBy { it.id }
            val eligible = nextPreview.items.filter { it.selectable && before[it.id]?.identityToken == it.identityToken }.map { it.id }.toSet()
            val kept = selected intersect eligible
            if (kept.size < selected.size) selectionNotice = "${kept.size} selected"
            selected = kept
        }
        if (nextPreview == null || nextPreview.generation != previous?.generation) reviewed = null
        scans[server] = next
    }

    LaunchedEffect(connected, request) {
        if (!connected) {
            legacy = false
            reviewed = null
            return@LaunchedEffect
        }
        var refresh = refreshRequested
        refreshRequested = false
        if (refresh) legacy = false
        while (true) {
            try {
                if (!legacy) {
                    try {
                        val reply = store.call(server, "cleanup_scan_status", jsonOf("refresh" to refresh), 15_000)
                        currentCoroutineContext().ensureActive()
                        val next = wireJson.decodeFromJsonElement(CleanupScanStatus.serializer(), reply)
                        apply(next)
                        refresh = false
                        delay(if (next.scanning) 1500 else 8000)
                        continue
                    } catch (failure: Exception) {
                        if (failure is CancellationException || !failure.message.orEmpty().contains("unknown command cleanup_scan_status")) throw failure
                        legacy = true
                    }
                }
                val previous = scans[server]
                val policy = try {
                    wireJson.decodeFromJsonElement(CleanupSettings.serializer(), store.call(server, "cleanup_settings", timeoutMs = 15_000))
                } catch (failure: Exception) {
                    if (failure is CancellationException) throw failure
                    previous?.settings ?: CleanupSettings()
                }
                currentCoroutineContext().ensureActive()
                apply(CleanupScanStatus(policy, scanning = true, preview = previous?.preview))
                val reply = store.call(server, "scan_cleanup", timeoutMs = 120_000)
                currentCoroutineContext().ensureActive()
                val result = wireJson.decodeFromJsonElement(CleanupPreview.serializer(), reply)
                apply(CleanupScanStatus(result.settings, false, result.note, if (result.note == null) result else previous?.preview))
                break
            } catch (failure: Exception) {
                if (failure is CancellationException) throw failure
                val previous = scans[server]
                apply(CleanupScanStatus(previous?.settings ?: CleanupSettings(), false, failure.message ?: "The machine did not respond", previous?.preview))
                if (legacy) break
                refresh = false
                delay(8000)
            }
        }
    }

    fun save(auto: Boolean, retention: Int) {
        working = true
        error = null
        scope.launch {
            try {
                val reply = store.call(server, "set_cleanup_settings", jsonOf("auto" to auto, "retentionDays" to retention))
                val saved = wireJson.decodeFromJsonElement(CleanupSettings.serializer(), reply)
                scans[server]?.let { scans[server] = it.copy(settings = saved) }
                daysInput = null
                reload(false)
            } catch (failure: Exception) {
                if (failure is CancellationException) throw failure
                error = failure.message
            } finally { working = false }
        }
    }

    val days = daysInput ?: (settings?.retentionDays ?: 30).toString()
    fun commitDays() {
        val policy = settings ?: return
        val value = days.toIntOrNull()
        if (value == null || value < 1) daysInput = null
        else if (value != policy.retentionDays) save(policy.auto, value)
    }

    val rows = preview?.items.orEmpty()
    val selectedItems = rows.filter { it.selectable && it.id in selected }
    val hidden = selectedItems.count { !filter.includes(it) }
    val bytes = estimate(selectedItems, rows)
    val canReview = connected && !working && status?.reviewAvailable == true && !preview?.generation.isNullOrEmpty()
    val scanning = connected && (status?.scanning ?: true)
    val scanTitle = when {
        preview != null -> "Last scan · ${scanTime(preview.scannedAt)}"
        !connected -> "Disconnected"
        status?.error != null -> "Couldn’t scan this machine"
        else -> "First scan in progress"
    }
    val scanDetail = when {
        !connected -> if (preview != null) "Disconnected. Showing the last completed results." else null
        status?.error != null -> if (preview != null) "Couldn’t refresh. Showing the last completed results." else status.error
        scanning -> if (preview == null) "Results will appear here when the scan finishes." else "Refreshing… Showing the last completed results."
        preview != null -> "About ${humanBytes(preview.reclaimableBytes)} reclaimable"
        else -> null
    }

    val footer: (@Composable () -> Unit)? = if (preview == null) null else {
        {
            FlowRow(
                Modifier.fillMaxWidth().background(Wain.raised).padding(horizontal = 16.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalArrangement = Arrangement.spacedBy(4.dp),
                maxItemsInEachRow = if (large) 1 else 2,
            ) {
                Column(Modifier.align(Alignment.CenterVertically)) {
                    Text("${selectedItems.size} selected" + if (hidden > 0) " · $hidden hidden" else "", style = Wain.Font.footnoteStrong)
                    Text(machine + if (selectedItems.isEmpty()) "" else " · About ${humanBytes(bytes)}", style = Wain.Font.footnote.copy(color = Wain.secondary))
                    if (legacy) Text("Update Wain on this machine to review cleanup.", style = Wain.Font.footnote.copy(color = Wain.secondary))
                }
                Button(
                    onClick = {
                        preview.generation?.let { reviewed = CleanupReview(machine, it, filter, selectedItems, rows, bytes) }
                    },
                    enabled = canReview && selectedItems.isNotEmpty(),
                    colors = ButtonDefaults.buttonColors(containerColor = Wain.primary, contentColor = Wain.onPrimary),
                    shape = RoundedCornerShape(Wain.Radius.md),
                    modifier = Modifier.heightIn(min = 48.dp).then(if (large) Modifier.fillMaxWidth() else Modifier),
                ) { Text("Review cleanup") }
            }
        }
    }
    SettingsPage("Storage", back, fill = Wain.page, footer = footer) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            RowGroup(fill = Wain.card) {
                Box {
                    Row(
                        Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable { picking = true }.padding(12.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Icon(Icons.Outlined.Dns, null, Modifier.size(18.dp), tint = Wain.secondary)
                        Column(Modifier.weight(1f)) {
                            Text(machine, style = Wain.Font.body)
                            Text(if (connected) "Connected" else "Disconnected", style = Wain.Font.footnote.copy(color = if (connected) Wain.add else Wain.secondary))
                        }
                        Text("⌄", style = Wain.Font.footnote)
                    }
                    DropdownMenu(picking, { picking = false }, Modifier.widthIn(min = 220.dp), offset = DpOffset(16.dp, 0.dp), containerColor = Wain.raised) {
                        for (host in machines) DropdownMenuItem(
                            text = { Text(host.name, style = Wain.Font.body) },
                            trailingIcon = if (host.id == server) ({ Icon(Icons.Filled.Check, "Chosen", Modifier.size(20.dp)) }) else null,
                            onClick = { pick(host.id); picking = false },
                        )
                    }
                }
            }
            RowGroup(fill = Wain.card) {
                Row(Modifier.padding(horizontal = 12.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (scanning) CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                    else Icon(Icons.Outlined.Storage, null, Modifier.size(16.dp), tint = Wain.secondary)
                    Column(Modifier.weight(1f).semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }) {
                        Text(scanTitle, style = Wain.Font.footnoteStrong)
                        scanDetail?.let { Text(it, style = Wain.Font.footnote.copy(color = if (status?.error == null) Wain.secondary else Wain.destructive)) }
                    }
                    if (connected && !scanning) TextButton({ reload(true) }, modifier = Modifier.heightIn(min = 48.dp)) {
                        Text(if (status?.error == null) "Refresh" else "Retry", color = Wain.link)
                    }
                }
            }

            error?.let { Text(it, style = Wain.Font.footnote.copy(color = Wain.destructive)) }

            RowGroup(fill = Wain.card) {
                if (large) SettingsRow("Cleanup policy", onClick = { expandingPolicy = !expandingPolicy })
                if (!large || expandingPolicy) {
                    Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(horizontal = 12.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                        Column(Modifier.weight(1f)) {
                            Text("Automatic cleanup", style = Wain.Font.body)
                            Text("Removes eligible unused Wain worktrees.", style = Wain.Font.footnote.copy(color = Wain.secondary))
                        }
                        Switch(checked = settings?.auto == true, enabled = connected && !working && settings != null,
                            onCheckedChange = { checked -> settings?.let { save(checked, it.retentionDays) } },
                            modifier = Modifier.semantics { contentDescription = "Automatic cleanup" })
                    }
                    RowDivider()
                    FlowRow(
                        Modifier.fillMaxWidth().padding(horizontal = 12.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        maxItemsInEachRow = if (large) 1 else 2,
                    ) {
                        Column(Modifier.align(Alignment.CenterVertically)) {
                            Text("Keep for", style = Wain.Font.body)
                            Text("Days since last use", style = Wain.Font.footnote.copy(color = Wain.secondary))
                        }
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            BasicTextField(
                                value = days, onValueChange = { daysInput = it.filter(Char::isDigit) },
                                enabled = connected && !working && settings != null, singleLine = true,
                                modifier = Modifier.width(52.dp).heightIn(min = 48.dp)
                                    .semantics { contentDescription = "Keep for, days" }
                                    .padding(vertical = 8.dp).background(Wain.well, RoundedCornerShape(Wain.Radius.sm)).padding(8.dp),
                                textStyle = Wain.Font.body,
                                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number, imeAction = ImeAction.Done),
                                keyboardActions = KeyboardActions(onDone = { commitDays() }),
                            )
                            Text(" days", style = Wain.Font.footnote.copy(color = Wain.secondary))
                            TextButton({ commitDays() }, enabled = connected && !working && settings != null && days != settings.retentionDays.toString(),
                                modifier = Modifier.heightIn(min = 48.dp)) { Text("Save") }
                        }
                    }
                }
            }
            if (preview == null) {
                StorageEmpty("No scan results yet", if (scanning) "Wain is reading storage on $machine." else null)
            } else {
                Text("Cleanup preview", Modifier.semantics { heading() }, style = Wain.Font.headline)
                FlowRow(
                    Modifier.fillMaxWidth().background(Wain.card, RoundedCornerShape(Wain.Radius.md)).padding(4.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp), verticalArrangement = Arrangement.spacedBy(4.dp),
                    maxItemsInEachRow = if (large) 2 else 3,
                ) {
                    for (choice in CleanupFilter.entries) {
                        Box(
                            Modifier.weight(1f).heightIn(min = 48.dp).clip(RoundedCornerShape(Wain.Radius.sm))
                                .background(if (choice == filter) Wain.selected else Wain.card)
                                .selectable(choice == filter, role = Role.Tab, onClick = { filter = choice }).padding(horizontal = 2.dp),
                            contentAlignment = Alignment.Center,
                        ) { Text(choice.label, style = Wain.Font.footnoteStrong) }
                    }
                }
                if (filter == CleanupFilter.Caches) {
                    Text("Build caches are files that tools recreate. Removing them can slow the next build.", style = Wain.Font.footnote.copy(color = Wain.secondary))
                }
                val visible = rows.filter { filter.includes(it) }
                if (visible.isEmpty()) {
                    StorageEmpty(filter.emptyTitle, if (filter == CleanupFilter.All) null else "Other items may appear under All.",
                        if (filter == CleanupFilter.All) null else { { filter = CleanupFilter.All } })
                } else {
                    RowGroup(fill = Wain.card) {
                        visible.forEachIndexed { index, item ->
                            if (index > 0) RowDivider()
                            val checked = item.id in selected
                            Row(
                                Modifier.fillMaxWidth().heightIn(min = 48.dp)
                                    .then(if (item.selectable) Modifier.toggleable(checked, enabled = connected && !working, role = Role.Checkbox) {
                                        selected = if (it) selected + item.id else selected - item.id
                                    } else Modifier)
                                    .padding(horizontal = 12.dp, vertical = 8.dp),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                val mark = when {
                                    !item.selectable -> Icons.Outlined.Lock
                                    checked -> Icons.Filled.CheckBox
                                    else -> Icons.Outlined.CheckBoxOutlineBlank
                                }
                                Icon(mark, null, Modifier.size(18.dp), tint = if (item.selectable) Wain.text else Wain.mark)
                                StorageItem(item, rows, item.reason, large)
                            }
                        }
                    }
                }
            }
            if (selectionNotice.isNotEmpty()) {
                androidx.compose.runtime.LaunchedEffect(selectionNotice) {
                    // TalkBack announces a changed selection after a refresh.
                    delay(4_000)
                    selectionNotice = ""
                }
                Text(selectionNotice, Modifier.semantics { liveRegion = LiveRegionMode.Polite }, style = Wain.Font.footnote)
            }
            report?.let { result ->
                GroupLabel("Last cleanup · ${humanBytes(result.freedBytes)} freed")
                RowGroup {
                    result.removed.forEach { SettingsRow("Removed ${it.name}", value = humanBytes(it.sizeBytes), trailing = false) }
                    result.skipped.forEach { SettingsRow("Kept ${it.name}", value = it.reason, trailing = false) }
                }
            }
        }
    }

    reviewed?.let { target ->
        StorageConfirmation(target, large, canReview, cancel = { reviewed = null }) {
            if (canReview) {
                reviewed = null
                working = true
                error = null
                scope.launch {
                    try {
                        val args = jsonOf("ids" to target.items.map { it.id }, "generation" to target.generation)
                        report = wireJson.decodeFromJsonElement(CleanupReport.serializer(), store.call(server, "confirm_cleanup", args))
                        selected = emptySet()
                    } catch (failure: Exception) {
                        if (failure is CancellationException) throw failure
                        error = failure.message
                    } finally {
                        working = false
                        reload(false)
                    }
                }
            }
        }
    }
}

@Composable
private fun StorageEmpty(title: String, detail: String?, showAll: (() -> Unit)? = null) {
    RowGroup(fill = Wain.card) {
        Column(Modifier.fillMaxWidth().padding(16.dp), horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Icon(Icons.Outlined.Storage, null, Modifier.size(18.dp), tint = Wain.secondary)
            Text(title, style = Wain.Font.headline)
            detail?.let { Text(it, style = Wain.Font.footnote.copy(color = Wain.secondary)) }
            showAll?.let { TextButton(it, modifier = Modifier.heightIn(min = 48.dp)) { Text("Show all", color = Wain.link) } }
        }
    }
}

@Composable
private fun StorageItem(item: CleanupItem, rows: List<CleanupItem>, subtitle: String, large: Boolean, exact: Boolean = false) {
    val title = item.name + if (item.kind == "buildCache") "/" else ""
    val ambiguous = exact && rows.any { it.id != item.id && it.name == item.name && it.detail == item.detail }
    val size = if (item.sizeUnavailable) "Size unavailable" else "Est. ${humanBytes(estimate(listOf(item), rows))}"
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(2.dp)) {
        if (large) Text(title, style = Wain.Font.footnoteStrong)
        else Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(title, Modifier.weight(1f), style = Wain.Font.footnoteStrong)
            Text(size, style = Wain.Font.footnote.copy(color = Wain.secondary))
        }
        Text(item.detail, style = Wain.Font.footnote.copy(color = Wain.secondary))
        Text(subtitle, style = Wain.Font.footnote.copy(color = if (exact) Wain.secondary else if (item.selectable) Wain.add else Wain.mark))
        if (ambiguous) Text(item.path, style = Wain.Font.footnote.copy(color = Wain.secondary))
        if (large) Text(size, style = Wain.Font.footnote.copy(color = Wain.secondary))
    }
}

@Composable
private fun StorageConfirmation(target: CleanupReview, large: Boolean, canReview: Boolean, cancel: () -> Unit, remove: () -> Unit) {
    val focus = remember { FocusRequester() }
    Dialog(onDismissRequest = cancel) {
        Column(
            Modifier.fillMaxWidth().background(Wain.menu, RoundedCornerShape(Wain.Radius.lg)).padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text("Remove ${itemCount(target.items.size)}?", Modifier.focusRequester(focus).focusable().semantics { heading() }, style = Wain.Font.headline)
            Text("${target.machine} · About ${humanBytes(target.bytes)}", style = Wain.Font.subhead.copy(color = Wain.secondary))
            Column(
                Modifier.weight(1f, fill = false).heightIn(max = 280.dp).background(Wain.card, RoundedCornerShape(Wain.Radius.md))
                    .verticalScroll(rememberScrollState()).padding(10.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                for (item in target.items.filter { !it.coveredBy(target.items) }) {
                    StorageItem(item, target.rows, visibility(item, target.filter), large, exact = true)
                    for (cache in target.items.filter { it.coveredBy(listOf(item)) }) {
                        Box(Modifier.padding(start = 12.dp)) {
                            StorageItem(cache, target.rows, "Included with worktree · ${visibility(cache, target.filter)}", large, exact = true)
                        }
                    }
                }
            }
            Text("This can’t be undone. Items that fail a final safety check are kept.", style = Wain.Font.footnote.copy(color = Wain.secondary))
            val removeButton: @Composable (Modifier) -> Unit = { modifier ->
                Button(remove, modifier.heightIn(min = 48.dp), enabled = canReview,
                    colors = ButtonDefaults.buttonColors(containerColor = Wain.unread, contentColor = Wain.onColor),
                    shape = RoundedCornerShape(Wain.Radius.md)) { Text("Remove ${itemCount(target.items.size)}") }
            }
            if (large) {
                removeButton(Modifier.fillMaxWidth())
                TextButton(cancel, Modifier.fillMaxWidth().heightIn(min = 48.dp)) { Text("Cancel") }
            } else {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    TextButton(cancel, Modifier.heightIn(min = 48.dp)) { Text("Cancel") }
                    removeButton(Modifier)
                }
            }
        }
        LaunchedEffect(Unit) { focus.requestFocus() }
    }
}

private val CleanupItem.selectable: Boolean get() = if (kind == "worktree") expired else kind == "buildCache" && removable

private val CleanupItem.parent: String get() = path.replace('\\', '/').substringBeforeLast('/', "")

private val CleanupItem.detail: String get() {
    val projectName = project.replace('\\', '/').trimEnd('/').substringAfterLast('/')
    if (kind == "worktree") return "Worktree · $projectName"
    return listOfNotNull(tool, projectName, parent.substringAfterLast('/')).filter(String::isNotEmpty).joinToString(" · ")
}

private fun CleanupItem.coveredBy(items: List<CleanupItem>) =
    kind == "buildCache" && items.any { it.kind == "worktree" && it.path.replace('\\', '/') == parent }

private fun estimate(items: List<CleanupItem>, all: List<CleanupItem>): Long =
    items.filter { !it.coveredBy(items) }.sumOf { item ->
        item.inclusiveSizeBytes ?: (item.sizeBytes + all.filter { it.coveredBy(listOf(item)) }.sumOf { it.sizeBytes })
    }

private fun scanTime(timestamp: String): String = runCatching {
    val date = OffsetDateTime.parse(timestamp).atZoneSameInstant(ZoneId.systemDefault())
    val formatter = if (date.toLocalDate() == LocalDate.now()) DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT)
    else DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT)
    formatter.format(date)
}.getOrDefault("Time unavailable")

private fun visibility(item: CleanupItem, filter: CleanupFilter) =
    "${if (filter.includes(item)) "Shown in" else "Hidden by"} ${filter.label}"

private fun itemCount(n: Int) = "$n ${if (n == 1) "item" else "items"}"
