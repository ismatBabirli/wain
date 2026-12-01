package com.wainhq.wain.ui

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.unit.dp
import com.wainhq.wain.model.prBodyMarkdown
import java.io.File

/**
 * ```mermaid fences in a PR's description, as the PR page draws one, then a chat reply's: a
 * sequence diagram, one taller than the screen (whose last boxes #111 cut off), a flowchart, one
 * mermaid refuses, a mindmap (which the bundled build leaves out) and one still streaming. Light
 * and Dark switch at the top.
 * `adb shell am start -n com.plorigo.wain/com.wainhq.wain.ui.MermaidDemoActivity --ez dark false`
 *
 * A real PR body can stand in for the sample, kept off the repo:
 * `adb shell "run-as com.plorigo.wain sh -c 'cat > files/mermaid-demo.md'" < body.md`
 */
class MermaidDemoActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Wain.dark = intent.getBooleanExtra("dark", Wain.dark)
        val body = File(filesDir, "mermaid-demo.md").takeIf { it.exists() }?.readText() ?: SAMPLE
        setContent { WainTheme { Demo(body) } }
    }
}

@Composable
private fun Demo(body: String) {
    val markdown = remember(body) { prBodyMarkdown(body) }
    LazyColumn(
        Modifier.fillMaxSize().background(Wain.page).systemBarsPadding(),
        contentPadding = PaddingValues(Wain.Space.l),
        verticalArrangement = Arrangement.spacedBy(Wain.Space.l),
    ) {
        item("modes") {
            Row(horizontalArrangement = Arrangement.spacedBy(Wain.Space.s)) {
                for ((label, dark) in listOf("Light" to false, "Dark" to true)) {
                    Box(
                        Modifier.clip(RoundedCornerShape(Wain.Radius.sm))
                            .background(if (Wain.dark == dark) Wain.selected else Wain.card)
                            .clickable { Wain.dark = dark }
                            .padding(horizontal = 14.dp, vertical = 8.dp),
                    ) { Text(label, style = Wain.Font.footnoteStrong) }
                }
            }
        }
        item("description") {
            Column(verticalArrangement = Arrangement.spacedBy(Wain.Space.s)) {
                Text("Description", Modifier.padding(horizontal = Wain.Space.xs), style = Wain.Font.footnote.copy(color = Wain.tertiary))
                Box(Modifier.prGroup()) { MarkdownText(markdown, style = Wain.Font.subhead) }
            }
        }
        item("reply") { MarkdownText(REPLY) }
    }
}

private val SAMPLE = """
## What changed

The phone draws a mermaid fence as its diagram.

```mermaid
sequenceDiagram
    participant Phone
    participant Server as wain-serve
    participant GitHub
    Phone->>Server: pr_detail
    Server->>GitHub: gh pr view
    GitHub-->>Server: body with a mermaid fence
    Server-->>Phone: the body
    Note over Phone: drawn in a web view once on screen
```

A tall one draws whole, its last row of boxes included:

```mermaid
sequenceDiagram
    participant Phone
    participant Server as wain-serve
    Phone->>Server: transcript page 1
    Server-->>Phone: events 1 to 200
    Phone->>Server: transcript page 2
    Server-->>Phone: events 201 to 400
    Phone->>Server: transcript page 3
    Server-->>Phone: events 401 to 600
    Phone->>Server: transcript page 4
    Server-->>Phone: events 601 to 800
    Phone->>Server: transcript page 5
    Server-->>Phone: events 801 to 1000
    Phone->>Server: transcript page 6
    Server-->>Phone: events 1001 to 1200
    Phone->>Server: transcript page 7
    Server-->>Phone: events 1201 to 1400
    Phone->>Server: transcript page 8
    Server-->>Phone: events 1401 to 1600
    Phone->>Server: follow the turn
    Server-->>Phone: live events
```

A fence mermaid cannot parse stays code:

```mermaid
graph TD
  A -->
  this is not mermaid ((
```
""".trimIndent()

private val REPLY = """
A reply in a chat draws one too:

```mermaid
graph LR
  A[Fence] --> B{Parses?}
  B -->|yes| C[Diagram]
  B -->|no| D[Code]
```

The bundled build leaves mindmaps out, so this stays code:

```mermaid
mindmap
  root
    phones
    desktop
```

And a fence still streaming stays code until it closes:

```mermaid
graph TD
  A --> B
""".trimIndent()
