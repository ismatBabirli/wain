package com.wainhq.wain.ui

import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.selectable
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.unit.dp
import com.wainhq.wain.model.Picks
import com.wainhq.wain.wire.CodexApprovalOptions

@Composable
internal fun CodexPermissionRows(
    mode: String, options: CodexApprovalOptions?, select: (String) -> Unit, locked: Boolean = false,
) {
    val effective = if (mode == "approveForMe" && options?.reviewing == false) options.effective else mode
    for ((id, label) in Picks.codexStances) {
        val selected = effective == id
        val enabled = !locked && if (id == "approveForMe") options?.reviewing == true else options?.allows(id) != false
        Row(
            Modifier.fillMaxWidth().heightIn(min = 48.dp)
                .selectable(selected, enabled = enabled, role = Role.RadioButton) { select(id) }
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text(label, style = Wain.Font.body)
                if (id == "approveForMe") {
                    Text(options?.reason ?: Picks.reviewDescription, style = Wain.Font.footnote, color = Wain.secondary)
                }
            }
            if (selected) Icon(Icons.Filled.Check, null, tint = Wain.text)
        }
    }
}
