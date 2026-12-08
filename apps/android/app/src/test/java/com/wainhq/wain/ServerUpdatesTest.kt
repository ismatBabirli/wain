package com.wainhq.wain

import com.wainhq.wain.store.verifyServerUpdate
import com.wainhq.wain.wire.Welcome
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ServerUpdatesTest {
    private val before = Welcome(release = "0.23.0")
    private val expected = "0.24.0"

    @Test
    fun waitsForTheOfferedReleaseThroughDisconnectAndAStaleWelcome() = runTest {
        val welcomes = flowOf(before, null, before.copy(stale = true), null, Welcome(release = expected))

        assertNull(verifyServerUpdate(welcomes, before, expected))
    }

    @Test
    fun rejectsAFreshWelcomeStillRunningTheOldVersion() = runTest {
        val welcomes = flowOf(before, null, before.copy())

        assertEquals(
            "The server reconnected without version 0.24.0. Check the server or try again.",
            verifyServerUpdate(welcomes, before, expected),
        )
    }

    @Test
    fun timesOutWithoutAVerifiableRestart() = runTest {
        val welcomes = flow {
            emit(before)
            emit(null)
            awaitCancellation()
        }

        assertEquals(
            "The server hasn't reported version 0.24.0. Check that it restarted, then try again.",
            verifyServerUpdate(welcomes, before, expected, timeoutMs = 100),
        )
    }
}
