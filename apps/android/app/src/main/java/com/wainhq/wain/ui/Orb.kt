package com.wainhq.wain.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.requiredSize
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.yogesharc.thinkingorbs.OrbState
import com.yogesharc.thinkingorbs.OrbVariant
import com.yogesharc.thinkingorbs.Orb as ThinkingOrb

/**
 * What the app is waiting on wherever an orb is drawn. Each maps to the orb the desktop draws for
 * the same wait, the iOS app's `Activity`.
 */
enum class OrbKind {
    /** A turn running: the row's slot, the transcript's working line. */
    Working,
    /** A subagent or delegated run. */
    Delegating,
    /** Background tasks outliving the turn. */
    Background,
    /** A server being reached again. */
    Reconnecting,
    /** Reading something in: a transcript, a list. No desktop twin; searching is the nearest. */
    Loading,
    /** Held for a time to come: the auto-continue after a usage limit resets. */
    Waiting,
}

/** The Thinking Orbs look a kind draws as. */
internal data class OrbLook(val state: OrbState, val variant: OrbVariant = OrbVariant.Default, val speed: Double = 1.0)

internal val OrbKind.look: OrbLook
    get() = when (this) {
        OrbKind.Working -> OrbLook(OrbState.Working)
        OrbKind.Delegating -> OrbLook(OrbState.Working, OrbVariant.Gyro)
        OrbKind.Background -> OrbLook(OrbState.Background, OrbVariant.Spiral)
        OrbKind.Reconnecting -> OrbLook(OrbState.Searching, OrbVariant.Lighthouse, speed = 3.0)
        OrbKind.Loading -> OrbLook(OrbState.Searching)
        OrbKind.Waiting -> OrbLook(OrbState.Waiting)
    }

/**
 * The orb for an activity, at the library's tuned 20dp unless asked. The iOS app's `Orb(activity)`.
 * Drawn in the page's ink: the library defaults to the content color, which Wain's pages don't set.
 */
@Composable
fun Orb(kind: OrbKind, size: Dp = 20.dp, modifier: Modifier = Modifier, label: String? = null) {
    val look = kind.look
    ThinkingOrb(look.state, modifier, look.variant, size, color = Wain.text, speed = look.speed, label = label)
}

/** Draw only the outer dots of the Working orb so the avatar owns the center. */
@Composable
internal fun BotWorkingOrb(working: Boolean, motion: Boolean, opacity: Float = 1f) {
    var present by remember { mutableStateOf(working) }
    val fade = remember { Animatable(if (motion) 0f else 1f) }
    LaunchedEffect(working, motion) {
        if (working) present = true
        val target = if (working) 1f else 0f
        if (!motion) fade.snapTo(target)
        else if (present) fade.animateTo(target, tween(120, easing = if (working) {
            CubicBezierEasing(0f, 0f, 0.58f, 1f)
        } else CubicBezierEasing(0.42f, 0f, 1f, 1f)))
        if (!working) present = false
    }
    if (!working && !present) return

    val look = OrbKind.Working.look
    ThinkingOrb(
        look.state,
        modifier = Modifier.requiredSize(64.dp).alpha((if (motion) fade.value else if (working) 1f else 0f) * opacity)
            .drawWithCache {
                val middle = size.width / 2
                val rim = Path().apply {
                    fillType = PathFillType.EvenOdd
                    for (radius in listOf(27.dp.toPx(), 22.dp.toPx())) {
                        addOval(Rect(middle - radius, middle - radius, middle + radius, middle + radius))
                    }
                }
                onDrawWithContent { clipPath(rim) { this@onDrawWithContent.drawContent() } }
            },
        variant = look.variant, size = 64.dp, color = Wain.text, speed = look.speed,
        paused = !working || !motion, density = 0.55,
    )
}

/** A yellow dashed circle turning once every 3s: a PR whose checks are running. */
@Composable
fun ChecksSpinner(size: Dp = 15.dp) {
    val t = rememberInfiniteTransition(label = "checks")
    val angle by t.animateFloat(0f, 360f, infiniteRepeatable(tween(3000, easing = LinearEasing)), label = "angle")
    Canvas(Modifier.size(size)) {
        val w = 1.5.dp.toPx()
        rotate(angle) {
            drawCircle(Wain.mark, this.size.minDimension / 2 - w, style = Stroke(w, pathEffect = PathEffect.dashPathEffect(floatArrayOf(2.4.dp.toPx(), 3.dp.toPx()))))
        }
    }
}
