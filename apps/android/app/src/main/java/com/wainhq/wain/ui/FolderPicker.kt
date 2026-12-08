package com.wainhq.wain.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.Home
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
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
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.wire.FolderListing
import com.wainhq.wain.wire.Project
import com.wainhq.wain.wire.WainError
import com.wainhq.wain.wire.decodeOrNull
import com.wainhq.wain.wire.jsonOf
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject

/**
 * Browses one machine's folders for Attach a folder, starting at its user home; iOS's
 * `FolderPicker` in FolderPicker.swift. The machine stays named at every level, and Up is
 * offered only where the server could read the parent back. Its attach is `add_project`,
 * the call the typed path made; a failed attach rechecks the exact path first, since the
 * call may have landed with its answer lost.
 */
@Composable
fun FolderPicker(server: String, place: String, back: () -> Unit, attached: (List<Project>, String) -> Unit) {
    val store = LocalStore.current
    val scope = rememberCoroutineScope()
    var listing by remember { mutableStateOf<FolderListing?>(null) }
    // The path last asked for, kept on screen when it could not be opened.
    var asked by remember { mutableStateOf<String?>(null) }
    // The machine's home, read off the first answer, for the way back from a lost folder.
    var home by remember { mutableStateOf<String?>(null) }
    var failure by remember { mutableStateOf<String?>(null) }
    var loading by remember { mutableStateOf(false) }
    var attaching by remember { mutableStateOf(false) }
    // The last failure was the attach itself, so Try again sends it again rather than re-reading.
    // The target whose attach failed, so Try again sends that path again.
    var failedTarget by remember { mutableStateOf<String?>(null) }
    // An attach whose answer was lost with the socket: checked, never assumed, once back.
    var pending by remember { mutableStateOf<String?>(null) }
    // The newest read, so a slow child cannot replace the folder the reader moved to.
    var readId by remember { mutableStateOf(0) }
    var typing by remember { mutableStateOf(false) }
    var typed by remember { mutableStateOf("") }
    val offline = store.serverState[server] != ConnState.Connected

    fun readable(e: Exception): String = when {
        e is WainError && e.message == "Not connected" -> "$place isn't connected."
        e is WainError && e.message?.startsWith("unknown command") == true -> "Update Wain on $place to browse folders."
        else -> e.message ?: "Couldn't read folders."
    }

    fun tail(path: String): String = path.trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\').ifEmpty { path }

    val shown = if (failure != null) asked ?: listing?.path ?: "Home" else listing?.path ?: asked ?: "Home"
    val upTarget = if (failure != null && asked != null && asked != listing?.path) listing?.path else parentOf(asked)
    val canAttach = listing != null && failure == null && !loading && !attaching && !offline && pending == null

    suspend fun read(path: String?) {
        if (attaching) return
        readId += 1
        val mine = readId
        loading = true
        failure = null
        failedTarget = null
        asked = path
        try {
            val args = if (path == null) JsonObject(emptyMap()) else jsonOf("path" to path)
            val read = decodeOrNull<FolderListing>(store.call(server, "browse_folders", args))
            if (mine != readId) return
            if (read != null) {
                listing = read
                asked = read.path
                if (home == null) home = read.path
            }
        } catch (e: Exception) {
            if (mine != readId) return
            failure = readable(e)
        }
        if (mine == readId) loading = false
    }

    fun send(target: String) {
        if (target.isBlank() || attaching) return
        attaching = true
        failure = null
        failedTarget = null
        pending = null
        scope.launch {
            try {
                attached(decodeOrNull<List<Project>>(store.call(server, "add_project", jsonOf("path" to target))).orEmpty(), target)
            } catch (e: Exception) {
                // The attach may have landed with its answer lost: the server's own
                // list is the only way to know, and the exact path is what to look for.
                val list = runCatching { decodeOrNull<List<Project>>(store.call(server, "list_projects")) }.getOrNull()
                when {
                    list == null -> {
                        // The socket dropped before the answer: the write may still land,
                        // so hold the path and check it once the machine is back.
                        pending = target
                        failure = "$place lost the connection. Attach is checked when it reconnects."
                    }
                    list.any { it.path == target } -> attached(list, target)
                    else -> { failedTarget = target; failure = readable(e) }
                }
            }
            attaching = false
        }
    }

    fun attach() {
        val at = listing?.path ?: return
        if (attaching || loading || offline || pending != null) return
        send(at)
    }

    /** After a reconnect: the exact path decides whether the lost attach landed, and only a checked miss sends it again. */
    suspend fun check(target: String) {
        if (attaching) return
        attaching = true
        val list = try {
            decodeOrNull<List<Project>>(store.call(server, "list_projects"))
        } catch (e: Exception) {
            pending = target
            failure = "$place lost the connection. Attach is checked when it reconnects."
            attaching = false
            return
        }
        attaching = false
        pending = null
        if (list != null && list.any { it.path == target }) attached(list, target) else send(target)
    }

    // A pending attach is bounded but not cancelable: Back waits for it.
    BackHandler(enabled = attaching) {}

    LaunchedEffect(server) { read(null) }
    // Back from a drop: the exact path decides whether the lost attach landed.
    LaunchedEffect(offline) { if (!offline) pending?.let { check(it) } }

    PickSheet("Folders", back = if (attaching) null else back) {
        PickSection("On $place") {
            PickCard {
                Row(Modifier.rowFrame(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                    Icon(Icons.Outlined.Folder, null, Modifier.size(22.dp), tint = Wain.secondary)
                    Text(shown, Modifier.weight(1f), style = Wain.Font.body, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
                if (failure == null && listing?.parent != null && !attaching) {
                    PickDivider()
                    Row(Modifier.rowFrame().clickable { scope.launch { read(listing?.parent) } }, verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                        Icon(Icons.Filled.ArrowUpward, null, Modifier.size(20.dp), tint = Wain.secondary)
                        Text("Up one level", style = Wain.Font.body)
                        Spacer(Modifier.weight(1f))
                        Text(tail(listing?.parent.orEmpty()), style = Wain.Font.footnote.copy(color = Wain.tertiary),
                            maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                }
                PickDivider()
                Row(Modifier.rowFrame().clickable(enabled = !attaching) { typed = ""; typing = true },
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                    Text("Enter a path", Modifier.weight(1f), style = Wain.Font.body)
                    Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, Modifier.size(18.dp), tint = Wain.tertiary)
                }
                PickDivider()
                Row(Modifier.rowFrame().alpha(if (canAttach) 1f else 0.5f).clickable(enabled = canAttach) { attach() },
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                    Icon(Icons.Filled.Check, null, Modifier.size(22.dp), tint = Wain.secondary)
                    Text(if (attaching) "Attaching…" else "Attach this folder", Modifier.weight(1f), style = Wain.Font.body.copy(color = Wain.link))
                }
            }
        }

        if (offline && failure == null) {
            PickSection("Folders") {
                PickCard {
                    Column(Modifier.padding(horizontal = 16.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("$place isn't connected.", style = Wain.Font.body.copy(color = Wain.destructive))
                        Text("The folders below are the last it read. Attach is off until it reconnects.", style = Wain.Font.footnote.copy(color = Wain.tertiary))
                    }
                    PickDivider()
                    RecoveryRow("Try again", Icons.Filled.Refresh, loading, enabled = !loading) { scope.launch { read(asked) } }
                }
            }
        }

        if (offline && failure == null) {
            PickSection("Folders") {
                PickCard {
                    Column(Modifier.padding(horizontal = 16.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("$place isn't connected.", style = Wain.Font.body.copy(color = Wain.destructive))
                        Text("The folders below are the last it read. Attach is off until it reconnects.",
                            style = Wain.Font.footnote.copy(color = Wain.tertiary))
                    }
                    PickDivider()
                    RecoveryRow("Try again", Icons.Filled.Refresh, loading, enabled = !loading) { scope.launch { read(asked) } }
                }
            }
        }

        if (failure != null) {
            PickSection("Folders") {
                PickCard {
                    Column(Modifier.padding(horizontal = 16.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(if (offline) "$place isn't connected." else sentence(failure.orEmpty()), style = Wain.Font.body.copy(color = Wain.destructive))
                        Text(
                            if (pending != null) "The attach didn't answer. It is checked when $place reconnects."
                            else "Nothing was attached. Try again, or go up to a folder that opens.",
                            style = Wain.Font.footnote.copy(color = Wain.tertiary),
                        )
                    }
                    PickDivider()
                    RecoveryRow(if (pending != null) "Check again" else "Try again", Icons.Filled.Refresh, loading, enabled = !loading && !attaching) {
                        scope.launch {
                            val p = pending
                            when {
                                p != null -> check(p)
                                failedTarget != null -> send(failedTarget!!)
                                else -> read(asked)
                            }
                        }
                    }
                    upTarget?.let {
                        PickDivider()
                        RecoveryRow("Up to ${tail(it)}", Icons.Filled.ArrowUpward, loading, enabled = !loading && !attaching) { scope.launch { read(it) } }
                    }
                    val start = home
                    if (start != null && start != shown && start != upTarget) {
                        PickDivider()
                        RecoveryRow("Home", Icons.Outlined.Home, loading, enabled = !loading && !attaching) { scope.launch { read(start) } }
                    }
                }
            }
        } else when {
            listing == null && loading -> Row(Modifier.padding(horizontal = 24.dp), verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                CircularProgressIndicator(Modifier.size(16.dp), color = Wain.secondary, strokeWidth = 2.dp)
                Text("Reading folders…", style = Wain.Font.body.copy(color = Wain.secondary))
            }
            listing != null -> PickSection("Folders") {
                PickCard {
                    val folders = listing?.folders.orEmpty()
                    if (folders.isEmpty()) Column(Modifier.padding(horizontal = 16.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text("No subfolders here.", style = Wain.Font.body)
                        Text("You can still attach this folder if it contains files.", style = Wain.Font.footnote.copy(color = Wain.tertiary))
                    }
                    folders.forEachIndexed { i, f ->
                        if (i > 0) PickDivider()
                        Row(Modifier.rowFrame().clickable(enabled = !loading && !attaching) { scope.launch { read(f.path) } },
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                            Icon(Icons.Outlined.Folder, null, Modifier.size(22.dp), tint = Wain.secondary)
                            Text(f.name, Modifier.weight(1f), style = Wain.Font.body, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, null, Modifier.size(18.dp), tint = Wain.tertiary)
                        }
                    }
                }
            }
        }
    }

    if (typing) {
        AlertDialog(
            { typing = false },
            confirmButton = {
                TextButton({ typing = false; send(typed.trim()) }, enabled = typed.isNotBlank()) {
                    Text("Attach", style = Wain.Font.pill.copy(color = if (typed.isNotBlank()) Wain.text else Wain.tertiary))
                }
            },
            dismissButton = { TextButton({ typing = false }) { Text("Cancel", style = Wain.Font.pill.copy(color = Wain.secondary)) } },
            title = { Text("Folder on $place", style = Wain.Font.headline) },
            text = { Field(typed, "~/code/project") { typed = it } },
            containerColor = Wain.raised,
        )
    }
}

@Composable
private fun RecoveryRow(label: String, icon: androidx.compose.ui.graphics.vector.ImageVector, loading: Boolean, enabled: Boolean, onClick: () -> Unit) {
    Row(Modifier.rowFrame().alpha(if (enabled) 1f else 0.5f).clickable(enabled = enabled, onClick = onClick),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp)) {
        if (loading) CircularProgressIndicator(Modifier.size(18.dp), color = Wain.secondary, strokeWidth = 2.dp)
        else Icon(icon, null, Modifier.size(20.dp), tint = Wain.secondary)
        Text(label, style = Wain.Font.body, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

/** The folder above [path], in the same spelling: a Windows drive root keeps its slash so it can still be opened. */
private fun parentOf(path: String?): String? {
    if (path == null) return null
    val p = path.replace('\\', '/').trimEnd('/')
    if (p.isEmpty()) return null
    val cut = p.lastIndexOf('/')
    if (cut < 0) return null
    if (cut == 0) return "/"
    val up = p.substring(0, cut)
    return if (up.length == 2 && up[1] == ':') "$up/" else up
}

@Composable
private fun Field(value: String, placeholder: String, change: (String) -> Unit) {
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    Box(
        Modifier.fillMaxWidth().heightIn(min = 44.dp).clip(RoundedCornerShape(Wain.Radius.md)).background(Wain.card)
            .border(1.dp, Wain.hairline, RoundedCornerShape(Wain.Radius.md)).padding(horizontal = 12.dp, vertical = 11.dp),
    ) {
        if (value.isEmpty()) Text(placeholder, style = Wain.Font.body.copy(color = Wain.tertiary))
        BasicTextField(
            value, change, Modifier.fillMaxWidth().focusRequester(focus), textStyle = Wain.Font.body, singleLine = true, cursorBrush = SolidColor(Wain.text),
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
        )
    }
}
