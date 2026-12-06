package com.wainhq.wain

import com.wainhq.wain.wire.CodexApprovalOptions
import com.wainhq.wain.wire.WainError
import com.wainhq.wain.wire.wireJson
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class CodexApprovalTest {
    @Test fun legacyOptionsKeepAutoAndOmitAutomaticReview() {
        val options = CodexApprovalOptions.unavailable("unknown command codex_approval_options")
        assertEquals("auto", options.effective)
        assertTrue(options.allows("auto"))
        assertTrue(options.allows("manual"))
        assertFalse(options.allows("approveForMe"))
        assertNull(options.reviewForStart("auto", true))
        assertNull(options.reviewForStart("auto", false))
    }

    @Test fun existingAutoOnlyToleratesMissingSetter() {
        assertTrue(CodexApprovalOptions.keepsLegacyAuto(false, "unknown command set_codex_approval"))
        assertFalse(CodexApprovalOptions.keepsLegacyAuto(true, "unknown command set_codex_approval"))
        assertFalse(CodexApprovalOptions.keepsLegacyAuto(null, "unknown command set_codex_approval"))
        assertFalse(CodexApprovalOptions.keepsLegacyAuto(false, "Host policy disallows Auto."))
    }

    @Test fun probeErrorsDoNotGrantLegacyPermissions() {
        val options = CodexApprovalOptions.unavailable("Codex error: unknown command codex_approval_options")
        assertNull(options.effective)
        assertFalse(options.allows("auto"))
        assertFalse(options.allows("manual"))
        assertThrows(WainError::class.java) { options.reviewForStart("auto", true) }
    }

    @Test fun noConfirmedModeDisablesBothWorkspaceChoices() {
        val options = wireJson.decodeFromString<CodexApprovalOptions>(
            """{"effective":null,"reviewing":false,"reason":"Policy denial","autoAllowed":true,"manualAllowed":true}""",
        )
        assertFalse(options.allows("auto"))
        assertFalse(options.allows("manual"))
        assertThrows(WainError::class.java) { options.reviewForStart("auto", true) }
        assertThrows(WainError::class.java) { options.reviewForStart("manual", false) }
    }

    @Test fun permittedManualFallbackKeepsDefaultRequestButRejectsExplicitAuto() {
        val options = wireJson.decodeFromString<CodexApprovalOptions>(
            """{"effective":"manual","reviewing":false,"autoAllowed":false,"manualAllowed":true}""",
        )
        assertEquals(true, options.reviewForStart("auto", true))
        assertThrows(WainError::class.java) { options.reviewForStart("auto", false) }
        assertEquals(false, options.reviewForStart("manual", false))
    }
}
