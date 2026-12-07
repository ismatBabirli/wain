package com.wainhq.wain.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Error
import androidx.compose.material.icons.filled.Info
import androidx.compose.material.icons.filled.PauseCircle
import androidx.compose.material.icons.outlined.Cloud
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.RoundRect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.wainhq.wain.model.CloudBilling
import com.wainhq.wain.model.CloudText
import kotlin.math.roundToInt

// Settings → Cloud's Plan, Usage and Biggest spenders cards (#255), read from `cloud_billing {org}`.
// Drawn to "Wain — Design System" › "Android — tabs" › "Plans and spend — Android, …". iOS's
// CloudBilling.swift, bar one thing: no Manage link, since buying is the website's and a phone
// shows no way to it.

/** Every group on Settings → Cloud: white on the page in light, as the boards draw them. */
internal val cloudGroupFill: Color get() = if (Wain.dark) Wain.raised else Wain.page

/** At the largest font the figures stack and the marks grow, as the 200% board draws them. */
@Composable
private fun large() = LocalDensity.current.fontScale >= 1.5f

private val figures get() = Wain.Font.footnote.copy(color = Wain.tertiary, fontFeatureSettings = "tnum")

@Composable
private fun BillingSection(title: String, content: @Composable ColumnScope.() -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(title, Modifier.padding(horizontal = 4.dp).semantics { heading() }, style = Wain.Font.footnote.copy(color = Wain.secondary))
        RowGroup(cloudGroupFill, Wain.Radius.xl, content)
    }
}

@Composable
private fun Hairline() = HorizontalDivider(color = Wain.hairline)

/** The plan, its strip, the balance and its bar; one row where the org has no plan at all. */
@Composable
fun CloudPlanCard(billing: CloudBilling) {
    BillingSection("Plan") {
        if (CloudText.noPlan(billing)) PlanRow(CloudText.noPlanLine(billing.organization.name), null)
        else {
            CloudText.strip(billing)?.let { StripRow(it) }
            PlanRow(billing.plan.name, CloudText.planDetail(billing))
            Hairline()
            Balance(CloudText.meter(billing), CloudText.planInfo(billing))
        }
    }
}

@Composable
private fun StripRow(strip: CloudText.Strip) {
    val out = strip.tone == CloudText.StripTone.Out
    val colour = if (out) Wain.destructive else Wain.mark
    Row(
        Modifier.fillMaxWidth().background(colour.copy(alpha = if (out) 0.12f else 0.18f)).semantics(mergeDescendants = true) {}
            .testTag("cloud.strip").padding(horizontal = 16.dp, vertical = 12.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Icon(if (out) Icons.Filled.PauseCircle else Icons.Filled.Error, null, Modifier.size(20.dp), tint = colour)
        Text(strip.text, Modifier.weight(1f), style = Wain.Font.footnote.copy(lineHeight = 20.sp, fontFeatureSettings = "tnum"))
    }
}

@Composable
private fun PlanRow(title: String, detail: String?) {
    val big = large()
    Row(
        Modifier.fillMaxWidth().heightIn(min = 56.dp).semantics(mergeDescendants = true) {}.padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = if (big) Alignment.Top else Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Icon(Icons.Outlined.Cloud, null, Modifier.padding(top = if (big) 4.dp else 0.dp).size(if (big) 32.dp else 24.dp), tint = Wain.secondary)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, style = Wain.Font.body)
            detail?.let { Text(it, style = Wain.Font.footnote.copy(color = Wain.tertiary)) }
        }
    }
}

@Composable
private fun Balance(m: CloudText.Meter, info: List<String>) {
    val big = large()
    val fill = when (m.tone) { "out" -> Wain.destructive; "warn" -> Wain.mark; else -> Wain.text }
    Column(Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, top = 14.dp, bottom = 16.dp), verticalArrangement = Arrangement.spacedBy(if (big) 12.dp else 10.dp)) {
        Column(Modifier.semantics(mergeDescendants = true) {}, verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(m.amount, style = Wain.Font.body.copy(fontSize = 22.sp, lineHeight = 28.sp, fontWeight = FontWeight.SemiBold, fontFeatureSettings = "tnum"))
            m.hours?.let { Text(it, style = Wain.Font.footnote.copy(color = Wain.tertiary)) }
        }
        m.used?.let { used ->
            val h = if (big) 10.dp else 6.dp
            val shape = RoundedCornerShape(h / 2)
            Box(
                Modifier.fillMaxWidth().height(h).clip(shape).background(Wain.card).semantics {
                    contentDescription = "Cloud time used"
                    stateDescription = "${(used * 100).roundToInt()} percent, ${m.start}"
                },
            ) { Box(Modifier.fillMaxWidth(used.toFloat()).fillMaxHeight().clip(shape).background(fill)) }
        }
        if (big) Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(m.start, style = figures)
            m.end?.let { Text(it, style = figures) }
        } else Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(m.start, Modifier.weight(1f), style = figures)
            m.end?.let { Text(it, style = figures) }
        }
        for (line in info) Column(Modifier.padding(top = 2.dp)) {
            Hairline()
            Row(Modifier.padding(top = 12.dp).semantics(mergeDescendants = true) {}, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Icon(Icons.Filled.Info, null, Modifier.padding(top = 1.dp).size(18.dp), tint = Wain.tertiary)
                Text(line, Modifier.weight(1f), style = Wain.Font.footnote.copy(color = Wain.secondary, lineHeight = 20.sp))
            }
        }
    }
}

/** The month's spend a bar a day, then hours and cost by size. */
@Composable
fun CloudUsageCard(usage: CloudBilling.Usage) {
    val (first, last) = CloudText.usageEnds(usage)
    val label = CloudText.barsLabel(usage)
    BillingSection("Usage") {
        Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text(CloudText.usageTitle(usage), style = Wain.Font.body.copy(fontWeight = FontWeight.SemiBold, fontFeatureSettings = "tnum"))
            DayBars(CloudText.usageBars(usage), Modifier.fillMaxWidth().height(72.dp).clearAndSetSemantics { contentDescription = label })
            Row(Modifier.fillMaxWidth().clearAndSetSemantics {}) {
                val small = Wain.Font.footnote.copy(color = Wain.tertiary, fontSize = 12.sp, lineHeight = 16.sp)
                Text(first, Modifier.weight(1f), style = small)
                Text(last, style = small)
            }
        }
        for (s in usage.sizes) {
            Hairline()
            Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp).semantics(mergeDescendants = true) {}.padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                val num = Wain.Font.body.copy(fontFeatureSettings = "tnum")
                Text(CloudText.sizeName(s.size) ?: s.size, Modifier.weight(1f), style = num)
                Text(CloudText.hours(s.seconds), Modifier.widthIn(min = 44.dp), style = num.copy(color = Wain.tertiary, textAlign = TextAlign.End))
                Text(CloudText.dollars(s.cents), Modifier.widthIn(min = 56.dp), style = num.copy(textAlign = TextAlign.End))
            }
        }
    }
}

/** Thirty-odd bars on one baseline, rounded on top, as the board's chart. */
@Composable
private fun DayBars(bars: List<CloudText.Bar>, modifier: Modifier) {
    val ink = Wain.text
    val stub = Wain.hairline
    Canvas(modifier) {
        val n = maxOf(1, bars.size)
        // The board's 612 viewBox: 15.87 a slot and 4 between, scaled to the width.
        val gap = size.width * 4 / 612
        val width = (size.width - gap * (n - 1)) / n
        val low = 3.dp.toPx()
        val corner = CornerRadius(2.5.dp.toPx())
        bars.forEachIndexed { i, bar ->
            val x = i * (width + gap)
            if (bar.state == CloudText.BarState.None) drawRect(stub, Offset(x, size.height - low), Size(width, low))
            else {
                val h = maxOf(low, size.height * bar.share.toFloat())
                val path = Path().apply {
                    addRoundRect(RoundRect(x, size.height - h, x + width, size.height, topLeftCornerRadius = corner, topRightCornerRadius = corner))
                }
                drawPath(path, if (bar.state == CloudText.BarState.Today) ink.copy(alpha = 0.38f) else ink)
            }
        }
    }
}

private const val SHOWN = 3

/** The three biggest spenders, and Show all for the rest. */
@Composable
fun CloudSpendersCard(usage: CloudBilling.Usage, showAll: () -> Unit) {
    BillingSection("Biggest spenders") {
        usage.spenders.take(SHOWN).forEachIndexed { i, s ->
            if (i > 0) Hairline()
            SpenderRow(s)
        }
        if (usage.spenders.size > SHOWN) {
            Hairline()
            Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).clickable(onClick = showAll).padding(horizontal = 16.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically) {
                Text("Show all", style = Wain.Font.body)
            }
        }
    }
}

@Composable
private fun SpenderRow(spender: CloudBilling.Spender) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = 64.dp).semantics(mergeDescendants = true) {}.padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(CloudText.spenderTitle(spender), style = Wain.Font.body)
            Text(CloudText.spenderLine(spender), style = Wain.Font.footnote.copy(color = Wain.tertiary))
        }
        Text(CloudText.dollars(spender.cents), style = Wain.Font.body.copy(fontFeatureSettings = "tnum"))
    }
}

/** Show all: every spender this month, biggest first. */
@Composable
fun CloudSpenders(usage: CloudBilling.Usage, back: () -> Unit) {
    SettingsPage("Biggest spenders", back) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(CloudText.spendersLine(usage), Modifier.padding(horizontal = 4.dp), style = Wain.Font.footnote.copy(color = Wain.secondary, fontFeatureSettings = "tnum"))
            RowGroup(cloudGroupFill, Wain.Radius.xl) {
                usage.spenders.forEachIndexed { i, s ->
                    if (i > 0) Hairline()
                    SpenderRow(s)
                }
            }
        }
    }
}

/** "Paused: Plorigo is out of Cloud time." at the end of a Cloud task's chat. */
@Composable
fun CloudPausedLine(text: String) {
    Row(Modifier.semantics(mergeDescendants = true) {}.testTag("cloud.paused"), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Icon(Icons.Filled.PauseCircle, null, Modifier.padding(top = 1.dp).size(18.dp), tint = Wain.destructive)
        Text(text, style = Wain.Font.footnote.copy(color = Wain.secondary, lineHeight = 20.sp))
    }
}

/** "80% used" at the end of the machine menu's Cloud row: the desktop's words and yellow tint. */
@Composable
fun CloudLowMark() {
    Text(
        "80% used",
        Modifier.clip(RoundedCornerShape(Wain.Radius.md)).background(Wain.mark.copy(alpha = 0.18f)).padding(horizontal = 8.dp, vertical = 2.dp),
        style = Wain.Font.footnote.copy(fontSize = 14.sp, lineHeight = 20.sp, fontWeight = FontWeight.Medium, fontFeatureSettings = "tnum"),
        maxLines = 1,
    )
}
