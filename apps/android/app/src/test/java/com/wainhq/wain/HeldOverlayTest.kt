package com.wainhq.wain

import com.wainhq.wain.wire.HeldFlag
import com.wainhq.wain.wire.SessionItem
import com.wainhq.wain.wire.overlayingHeld
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/** A Set aside or Archive queued on another server draws over the row this phone last read. */
class HeldOverlayTest {
    private val created = "2026-11-01T00:00:00Z"

    private fun item(created: String) = SessionItem(
        sessionId = "s", cwd = "/r", projectPath = "/r", title = "t", model = "m",
        modified = "2026-11-01T00:00:00Z", archived = false, pinned = false, aside = false,
        created = created,
    )

    @Test fun queuedAsideAndArchiveDrawOverTheirGeneration() {
        val aside = HeldFlag(machine = "m", sessionId = "s", created = created, aside = true, pinned = true, at = "2026-11-03T00:00:00Z")
        assertEquals(true, item(created).overlayingHeld(listOf(aside))?.aside)
        assertEquals(true, item(created).overlayingHeld(listOf(aside))?.pinned)
        assertEquals(false, item("2026-11-02T00:00:00Z").overlayingHeld(listOf(aside))?.aside)

        val settle = HeldFlag(
            machine = "m", sessionId = "s", archived = true, removeWorktree = true,
            end = HeldFlag.HeldEnd(created, delete = false), at = "2026-11-03T00:00:00Z",
        )
        assertEquals(true, item(created).overlayingHeld(listOf(settle))?.archived)
        assertEquals(false, item("2026-11-02T00:00:00Z").overlayingHeld(listOf(settle))?.archived)
        assertEquals(false, item(created).overlayingHeld(listOf(settle.copy(end = null)))?.archived)
    }

    @Test fun queuedDeleteEndsTheRowAndBringBackRestartsTheClock() {
        val end = HeldFlag(machine = "m", sessionId = "s", end = HeldFlag.HeldEnd(created, delete = true), at = "2026-11-03T00:00:00Z")
        assertNull(item(created).overlayingHeld(listOf(end)))

        val back = HeldFlag(machine = "m", sessionId = "s", aside = false, at = "2026-11-04T00:00:00Z")
        val brought = item(created).overlayingHeld(listOf(back))
        assertEquals(false, brought?.aside)
        assertEquals("2026-11-04T00:00:00Z", brought?.modified)
    }
}
