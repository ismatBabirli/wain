package com.wainhq.wain

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasContentDescription
import androidx.compose.ui.test.junit4.v2.createComposeRule
import androidx.compose.ui.test.performSemanticsAction
import com.wainhq.wain.ui.NewTaskFab
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test

/** Run on an emulator or phone: `./gradlew connectedDebugAndroidTest`. */
class NewTaskFabTest {
    @get:Rule val rule = createComposeRule()

    /**
     * TalkBack names the FAB from its content description and says "button" from its role, at
     * the list's top and folded to its pencil once the list scrolls (#247). Its double tap is
     * the click action.
     */
    @Test fun newTaskIsNamedExpandedAndFolded() {
        var expanded by mutableStateOf(true)
        var opened = 0
        rule.setContent { NewTaskFab(expanded, Modifier) { opened++ } }
        for (state in listOf(true, false)) {
            expanded = state
            rule.onNode(hasContentDescription("New task") and SemanticsMatcher.expectValue(SemanticsProperties.Role, Role.Button))
                .performSemanticsAction(SemanticsActions.OnClick)
        }
        assertEquals(2, opened)
    }
}
