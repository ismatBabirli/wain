package com.wainhq.wain.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import com.wainhq.wain.model.IssueTarget
import com.wainhq.wain.model.LinearWorkspace
import com.wainhq.wain.model.MdBlock
import com.wainhq.wain.model.classifyIssueUrl
import com.wainhq.wain.model.findIssueRefs
import com.wainhq.wain.model.hiding
import com.wainhq.wain.model.imagePaths
import com.wainhq.wain.model.markdownBlocks
import com.wainhq.wain.model.recordingPaths
import com.wainhq.wain.wire.ImageRef

private val inline = Regex("""`([^`]+)`|\*\*(.+?)\*\*|__(.+?)__|(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?!\w)|(?<![\w_])_(?!\s)(.+?)(?<!\s)_(?!\w)|\[([^\]]+)]\(([^)\s]+)\)|(https?://[^\s<>()]+[^\s<>().,;:!?'"])""")

/**
 * What a message's issue, PR and ticket links need (#191), from a server that serves them: the
 * Linear workspace bare IDs are read against, and a tap. `bare` is whether the app linked it from a
 * bare ID; null for a tap outside a message, which reports nothing.
 */
class IssueLinks(val workspace: LinearWorkspace?, val open: (url: String, target: IssueTarget, bare: Boolean?) -> Unit)

/** Null where no server serves issue links: bare IDs stay plain and every link opens in the browser. */
val LocalIssueLinks = compositionLocalOf<IssueLinks?> { null }

/**
 * Bold, italics, code spans and links inside one block. With [links], a tap on an issue, PR or
 * ticket URL goes where the app routes it, and with [bare] too, the bare references in its prose
 * link: an agent's message alone, never an issue body or a comment.
 */
fun inlineMarkdown(text: String, base: SpanStyle = SpanStyle(), links: IssueLinks? = null, bare: Boolean = false): AnnotatedString = buildAnnotatedString {
    fun link(url: String, label: String, fromBare: Boolean) {
        val style = TextLinkStyles(SpanStyle(color = Wain.link))
        val target = links?.let { classifyIssueUrl(url) }
        withLink(if (target == null) LinkAnnotation.Url(url, style) else LinkAnnotation.Url(url, style) { links.open(url, target, fromBare) }) { append(label) }
    }
    fun prose(s: String) {
        var at = 0
        if (bare && links != null) for (m in findIssueRefs(s, links.workspace)) {
            append(s.substring(at, m.start))
            link(m.href, s.substring(m.start, m.end), fromBare = true)
            at = m.end
        }
        append(s.substring(at))
    }
    var at = 0
    for (m in inline.findAll(text)) {
        prose(text.substring(at, m.range.first))
        val g = m.groupValues
        when {
            g[1].isNotEmpty() -> withStyle(SpanStyle(fontFamily = FontFamily.Monospace, fontSize = 0.88.em, background = Wain.text.copy(alpha = 0.08f))) { append(g[1]) }
            g[2].isNotEmpty() -> withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { append(inlineMarkdown(g[2], base, links, bare)) }
            g[3].isNotEmpty() -> withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) { append(inlineMarkdown(g[3], base, links, bare)) }
            g[4].isNotEmpty() -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { append(inlineMarkdown(g[4], base, links, bare)) }
            g[5].isNotEmpty() -> withStyle(SpanStyle(fontStyle = FontStyle.Italic)) { append(inlineMarkdown(g[5], base, links, bare)) }
            g[6].isNotEmpty() -> link(g[7], g[6], fromBare = false)
            else -> link(g[8], g[8], fromBare = false)
        }
        at = m.range.last + 1
    }
    prose(text.substring(at))
}

/**
 * A message's markdown, block by block, then the recordings and pictures it names by path. [agent]:
 * an agent's own message, whose bare issue and ticket IDs link (#191).
 */
@Composable
fun MarkdownText(text: String, style: TextStyle = Wain.Font.body, modifier: Modifier = Modifier, agent: Boolean = false) {
    val links = LocalIssueLinks.current
    val recordings = remember(text) { recordingPaths(text) }
    val images = remember(text) { imagePaths(text) }
    val blocks = remember(text, recordings, images) { markdownBlocks(hiding(recordings + images, text)) }
    Column(modifier, verticalArrangement = Arrangement.spacedBy(10.dp)) {
        for (block in blocks) Block(block, style) { inlineMarkdown(it, links = links, bare = agent) }
        for (path in recordings) RecordingPlayer(path)
        for (path in images) InlineImage(ImageRef(path = path), fallback = path)
    }
}

@Composable
private fun Block(block: MdBlock, style: TextStyle, spans: (String) -> AnnotatedString) {
    when (block) {
        is MdBlock.Prose -> Text(spans(block.text), style = style)
        is MdBlock.Heading -> Text(
            spans(block.text),
            Modifier.padding(top = 4.dp),
            style = if (block.level <= 2) Wain.Font.title else Wain.Font.headline,
        )
        is MdBlock.Bullets -> Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            for (item in block.items) Row(Modifier.padding(start = (item.indent * 18).dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(item.marker, style = style.copy(color = Wain.tertiary))
                Text(spans(item.text), style = style)
            }
        }
        is MdBlock.Quote -> Text(
            spans(block.text),
            Modifier
                .drawBehind { drawRect(Wain.border, Offset.Zero, size.copy(width = 3.dp.toPx())) }
                .padding(start = 12.dp),
            style = style.copy(color = Wain.secondary),
        )
        is MdBlock.Code -> if (block.language == "mermaid" && block.closed) MermaidDiagram(block.text) else CodeBlock(block.text)
        MdBlock.Rule -> Box(Modifier.padding(vertical = 4.dp).fillMaxWidth().height(1.dp).background(Wain.border))
        is MdBlock.Image -> InlineImage(ImageRef(url = block.url), fallback = block.alt.ifEmpty { block.url })
        is MdBlock.Table -> Table(block.rows, style, spans)
    }
}

@Composable
fun CodeBlock(text: String) {
    Box(Modifier.fillMaxWidth().well()) {
        Text(
            text,
            Modifier.horizontalScroll(rememberScrollState()).padding(12.dp),
            style = Wain.Font.footnote.copy(fontFamily = FontFamily.Monospace),
            softWrap = false,
        )
    }
}

/**
 * A bordered table. Each column takes the width its longest cell asks for, between 72 and 240dp,
 * and the table scrolls sideways where they cannot all fit.
 */
@Composable
private fun Table(rows: List<List<String>>, style: TextStyle, spans: (String) -> AnnotatedString) {
    val columns = rows.maxOfOrNull { it.size } ?: 0
    if (columns == 0) return
    val widths = (0 until columns).map { c ->
        val longest = rows.maxOf { (it.getOrNull(c) ?: "").length }
        (longest * 8 + 20).coerceIn(72, 240).dp
    }
    val line = Wain.text.copy(alpha = 0.15f)
    val shape = RoundedCornerShape(10.dp)
    Box(Modifier.horizontalScroll(rememberScrollState())) {
        Column(Modifier.clip(shape).border(1.dp, line, shape)) {
            rows.forEachIndexed { r, row ->
                if (r > 0) Box(Modifier.height(1.dp).width(widths.fold(0.dp) { a, b -> a + b }).background(line))
                Row(Modifier.height(IntrinsicSize.Min)) {
                    for (c in 0 until columns) {
                        if (c > 0) Box(Modifier.width(1.dp).fillMaxHeight().background(line))
                        Text(
                            spans(row.getOrNull(c) ?: ""),
                            Modifier
                                .width(widths[c])
                                .fillMaxHeight()
                                .background(if (r == 0) Wain.text.copy(alpha = 0.06f) else Color.Transparent)
                                .padding(horizontal = 10.dp, vertical = 6.dp),
                            style = style.copy(fontWeight = if (r == 0) FontWeight.SemiBold else style.fontWeight),
                        )
                    }
                }
            }
        }
    }
}
