package com.wainhq.wain.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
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
import androidx.compose.material.icons.outlined.Dns
import androidx.compose.material.icons.outlined.Storage
import androidx.compose.material3.AlertDialog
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
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.wire.jsonOf
import com.wainhq.wain.wire.wireJson
import kotlinx.coroutines.launch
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
)

@Serializable
data class CleanupPreview(
    val machine: String = "", val settings: CleanupSettings = CleanupSettings(),
    val items: List<CleanupItem> = emptyList(), val reclaimableBytes: Long = 0, val totalBytes: Long = 0,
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

/** Settings › Storage: one machine at a time, its policy, its leftovers and what cleaning them did. */
@Composable
fun StorageSettings(back: () -> Unit) {
    val store = LocalStore.current
    val machines = store.live.filter { store.serverState[it.id] == ConnState.Connected }
    var picked by remember { mutableStateOf<String?>(null) }
    // A machine that went away takes the pick back to the first.
    val server = machines.firstOrNull { it.id == picked }?.id ?: machines.firstOrNull()?.id
    var preview by remember(server) { mutableStateOf<CleanupPreview?>(null) }
    var selected by remember(server) { mutableStateOf(setOf<String>()) }
    var report by remember(server) { mutableStateOf<CleanupReport?>(null) }
    var days by remember(server) { mutableStateOf("30") }
    var picking by remember { mutableStateOf(false) }
    var asking by remember { mutableStateOf(false) }
    var error by remember(server) { mutableStateOf<String?>(null) }
    val scope = rememberCoroutineScope()

    suspend fun read() {
        val s = server ?: return
        runCatching { wireJson.decodeFromJsonElement(CleanupPreview.serializer(), store.call(s, "scan_cleanup")) }
            .onSuccess { preview = it; days = it.settings.retentionDays.toString(); selected = emptySet(); error = null }
            .onFailure { error = it.message ?: "Couldn't scan this machine" }
    }

    LaunchedEffect(server) { read() }

    fun save(auto: Boolean, retention: Int) = scope.launch {
        val s = server ?: return@launch
        if (retention < 1) return@launch
        runCatching {
            store.call(s, "set_cleanup_settings", jsonOf("auto" to auto, "retentionDays" to retention))
        }.onFailure { error = it.message }.onSuccess { read() }
    }

    /// The field is text until it is committed; the number pad has no Done of
    /// its own on every keyboard, so Save is a real control too.
    fun commitDays(p: CleanupPreview) {
        val n = days.toIntOrNull()
        if (n == null || n < 1) {
            days = p.settings.retentionDays.toString()
            return
        }
        if (n != p.settings.retentionDays) save(p.settings.auto, n)
    }

    SettingsPage("Storage", back) {
        RowGroup {
            Box {
                SettingsRow(
                    "Machine", icon = { Icon(Icons.Outlined.Dns, null, Modifier.size(20.dp), tint = Wain.secondary) },
                    value = server?.let { store.name(it) } ?: "None connected",
                    onClick = if (machines.size > 1) ({ picking = true }) else null,
                )
                DropdownMenu(picking, { picking = false }, Modifier.widthIn(min = 220.dp), offset = DpOffset(16.dp, 0.dp), containerColor = Wain.raised) {
                    for (m in machines) DropdownMenuItem(
                        text = { Text(m.name, style = Wain.Font.body, maxLines = 1) },
                        trailingIcon = if (m.id == server) ({ Icon(Icons.Filled.Check, "Chosen", Modifier.size(20.dp), tint = Wain.text) }) else null,
                        onClick = { picked = m.id; picking = false },
                    )
                }
            }
            preview?.let { p ->
                RowDivider()
                Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("Automatic cleanup", style = Wain.Font.body)
                        Text("Removes unused worktrees after the retention period.", style = Wain.Font.footnote.copy(color = Wain.secondary))
                    }
                    Switch(checked = p.settings.auto, onCheckedChange = { save(it, p.settings.retentionDays) })
                }
                RowDivider()
                Row(Modifier.fillMaxWidth().heightIn(min = 52.dp).padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                    Column(Modifier.weight(1f)) {
                        Text("Keep for", style = Wain.Font.body)
                        Text("Days since last use · any whole number, 29 included", style = Wain.Font.footnote.copy(color = Wain.secondary))
                    }
                    BasicTextField(
                        value = days,
                        onValueChange = { days = it.filter(Char::isDigit) },
                        modifier = Modifier.width(48.dp).background(Wain.well, RoundedCornerShape(Wain.Radius.sm)).padding(8.dp),
                        textStyle = Wain.Font.body.copy(color = Wain.text),
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number, imeAction = ImeAction.Done),
                        keyboardActions = KeyboardActions(onDone = { commitDays(p) }),
                    )
                    Text(" days", style = Wain.Font.footnote.copy(color = Wain.secondary))
                    TextButton({ commitDays(p) }, enabled = days != p.settings.retentionDays.toString()) { Text("Save") }
                }
            }
        }
        GroupLabel("Cleanup runs on the machine that owns the files.")

        error?.let { Text(it, Modifier.padding(horizontal = 12.dp), style = Wain.Font.subhead.copy(color = Wain.destructive)) }

        val p = preview
        if (p != null) {
            GroupLabel("${p.machine} · ${humanBytes(p.reclaimableBytes)} reclaimable")
            if (p.items.isEmpty()) {
                Text("Nothing left behind on this machine.", Modifier.padding(horizontal = 12.dp), style = Wain.Font.subhead.copy(color = Wain.secondary))
            } else {
                RowGroup {
                    p.items.forEachIndexed { i, item ->
                        if (i > 0) RowDivider(48.dp)
                        // The server's own rule: a worktree needs age and safety,
                        // a cache only safety.
                        val canPick = item.removable && (item.kind != "worktree" || item.expired)
                        Row(
                            Modifier.fillMaxWidth().heightIn(min = 60.dp)
                                .then(if (canPick) Modifier.clickable {
                                    selected = if (item.id in selected) selected - item.id else selected + item.id
                                } else Modifier)
                                .padding(horizontal = 16.dp, vertical = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            Icon(
                                if (item.id in selected) Icons.Filled.Check else Icons.Outlined.Storage, null,
                                Modifier.size(20.dp), tint = if (canPick) Wain.text else Wain.tertiary,
                            )
                            Column(Modifier.weight(1f)) {
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Text("${if (item.kind == "worktree") "Worktree" else "Cache"} · ${item.name}",
                                        style = Wain.Font.body, maxLines = 1, modifier = Modifier.weight(1f))
                                    Text(humanBytes(item.sizeBytes), style = Wain.Font.footnote.copy(color = Wain.secondary))
                                }
                                Text(item.path, style = Wain.Font.footnote.copy(color = Wain.tertiary), maxLines = 1)
                                Text(item.reason, style = Wain.Font.footnote.copy(color = if (item.removable) Wain.add else Wain.accent), maxLines = 2)
                            }
                        }
                    }
                }
                Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text("${selected.size} selected", Modifier.weight(1f), style = Wain.Font.footnote.copy(color = Wain.secondary))
                    TextButton({ asking = true }, enabled = selected.isNotEmpty()) { Text("Clean up") }
                }
            }
        }

        report?.let { r ->
            GroupLabel("Last cleanup · ${humanBytes(r.freedBytes)} freed")
            RowGroup {
                r.removed.forEach { SettingsRow("Removed ${it.name}", value = humanBytes(it.sizeBytes), trailing = false) }
                r.skipped.forEach { SettingsRow("Kept ${it.name}", value = it.reason, trailing = false) }
            }
        }

        if (asking) AlertDialog(
            onDismissRequest = { asking = false },
            title = { Text("Clean up ${selected.size} items?") },
            text = { Text("This deletes Wain worktrees and rebuildable caches on ${preview?.machine ?: "this machine"}. Uncommitted or unpushed work is never among them. It cannot be undone.") },
            confirmButton = {
                TextButton(onClick = {
                    asking = false
                    val s = server ?: return@TextButton
                    scope.launch {
                        runCatching {
                            wireJson.decodeFromJsonElement(
                                CleanupReport.serializer(),
                                store.call(s, "clean_cleanup", jsonOf("ids" to selected.toList())),
                            )
                        }.onSuccess { report = it; read() }.onFailure { error = it.message }
                    }
                }) { Text("Remove") }
            },
            dismissButton = { TextButton({ asking = false }) { Text("Cancel") } },
        )
    }
}
