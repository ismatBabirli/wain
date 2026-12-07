package com.wainhq.wain.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.ArrowUpward
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.outlined.Folder
import androidx.compose.material.icons.outlined.Home
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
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
    val offline = store.serverState[server] != ConnState.Connected

    fun readable(e: Exception): String = when {
        e is WainError && e.message == "Not connected" -> "$place isn't connected."
        e is WainError && e.message?.startsWith("unknown command") == true -> "Update Wain on $place to browse folders."
        else -> e.message ?: "Couldn't read folders."
    }

    fun tail(path: String): String = path.trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\').ifEmpty { path }

    val shown = if (failure != null) asked ?: listing?.path ?: "Home" else listing?.path ?: asked ?: "Home"
    val upTarget = if (failure != null && asked != null && asked != listing?.path) listing?.path else parentOf(asked)
    val canAttach = listing != null && failure == null && !loading && !attaching && !offline

    suspend fun read(path: String?) {
        if (attaching) return
        loading = true
        failure = null
        asked = path
        try {
            val args = if (path == null) JsonObject(emptyMap()) else jsonOf("path" to path)
            val read = decodeOrNull<FolderListing>(store.call(server, "browse_folders", args))
            if (read != null) {
                listing = read
                asked = read.path
                if (home == null) home = read.path
            }
        } catch (e: Exception) {
            failure = readable(e)
        }
        loading = false
    }

    fun attach() {
        val at = listing?.path ?: return
        if (!canAttach) return
        attaching = true
        failure = null
        scope.launch {
            try {
                attached(decodeOrNull<List<Project>>(store.call(server, "add_project", jsonOf("path" to at))).orEmpty(), at)
            } catch (e: Exception) {
                // The attach may have landed with its answer lost: the server's own
                // list is the only way to know, and the exact path is what to look for.
                val list = runCatching { decodeOrNull<List<Project>>(store.call(server, "list_projects")) }.getOrNull()
                if (list != null && list.any { it.path == at }) attached(list, at) else failure = readable(e)
            }
            attaching = false
        }
    }

    // A pending attach is bounded but not cancelable: Back waits for it.
    BackHandler(enabled = attaching) {}

    LaunchedEffect(server) { read(null) }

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
                Row(Modifier.rowFrame().alpha(if (canAttach) 1f else 0.5f).clickable(enabled = canAttach) { attach() },
                    verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(16.dp)) {
                    Icon(Icons.Filled.Check, null, Modifier.size(22.dp), tint = Wain.secondary)
                    Text(if (attaching) "Attaching…" else "Attach this folder", Modifier.weight(1f), style = Wain.Font.body.copy(color = Wain.link))
                }
            }
        }

        if (failure != null) {
            PickSection("Folders") {
                PickCard {
                    Column(Modifier.padding(horizontal = 16.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Text(if (offline) "$place isn't connected." else sentence(failure.orEmpty()), style = Wain.Font.body.copy(color = Wain.destructive))
                        Text("Nothing was attached. Try again, or go up to a folder that opens.", style = Wain.Font.footnote.copy(color = Wain.tertiary))
                    }
                    PickDivider()
                    RecoveryRow("Try again", Icons.Filled.Refresh, loading, enabled = !loading && !attaching) { scope.launch { read(asked) } }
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
