package com.wainhq.wain.store

import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.snapshotFlow
import com.wainhq.wain.model.Releases
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.wire.Welcome
import com.wainhq.wain.wire.jsonOf
import com.wainhq.wain.wire.str
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull

private const val UPDATE_TIMEOUT_MS = 320_000L
private const val RESTART_TIMEOUT_MS = 30 * 60_000L

/** Keeps each server's update alive while its detail screen is closed. */
class ServerUpdates(private val store: Store) {
    private sealed interface State {
        data class Running(val job: Job) : State
        data class Failed(val release: String, val message: String) : State
    }

    private val states = mutableStateMapOf<String, State>()

    fun updating(id: String): Boolean = states[id] is State.Running

    fun error(id: String, offered: String): String? =
        (states[id] as? State.Failed)?.takeIf { it.release == offered }?.message

    fun start(id: String, expected: String) {
        if (updating(id) || store.serverState[id] != ConnState.Connected) return
        val before = store.connection(id)?.welcome ?: return
        val installed = before.release ?: return
        if (before.macApp || !Releases.behind(installed, expected)) return

        val channel = if ('-' in installed) "beta" else "stable"
        val job = store.scope.launch(start = CoroutineStart.LAZY) {
            val error = try {
                when (store.call(id, "update_server", jsonOf("channel" to channel), timeoutMs = UPDATE_TIMEOUT_MS).str) {
                    "restarting" -> verifyServerUpdate(
                        snapshotFlow {
                            if (store.serverState[id] == ConnState.Connected) {
                                // A quick reconnect can deliver a welcome equal to the old one.
                                store.connection(id)?.welcome?.takeUnless { it === before }
                            } else null
                        },
                        before,
                        expected,
                    )
                    "current" -> "No newer release was installed. Check for updates on the server or try again."
                    else -> "The server did not confirm the update. Check its version or try again."
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val reason = e.message ?: "Update failed"
                if (reason.startsWith("unknown command")) {
                    "This server is too old to update from the app. Run wain update on the server, then restart it."
                } else {
                    "${reason.trimEnd('.')}. Try again."
                }
            }
            if (error == null) states.remove(id) else states[id] = State.Failed(expected, error)
        }
        states[id] = State.Running(job)
        job.start()
    }

    fun forget(id: String) {
        (states.remove(id) as? State.Running)?.job?.cancel()
    }
}

/** A fresh welcome from a binary still waiting to restart can still report the old release. */
internal suspend fun verifyServerUpdate(
    welcomes: Flow<Welcome?>,
    before: Welcome,
    expected: String,
    timeoutMs: Long = RESTART_TIMEOUT_MS,
): String? {
    val after = withTimeoutOrNull(timeoutMs) {
        welcomes.first { welcome ->
            welcome != null && welcome !== before &&
                (!welcome.stale || welcome.release?.let { !Releases.behind(it, expected) } == true)
        }
    } ?: return "The server hasn't reported version $expected. Check that it restarted, then try again."
    return if (after.release?.let { !Releases.behind(it, expected) } == true) null
    else "The server reconnected without version $expected. Check the server or try again."
}
