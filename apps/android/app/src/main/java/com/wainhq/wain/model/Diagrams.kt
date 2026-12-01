package com.wainhq.wain.model

import kotlin.math.ceil

/** A mermaid diagram as the web view drew it: its SVG and its own size in CSS pixels, which are dp in a web view. */
data class Drawing(val svg: String, val width: Float, val height: Float)

/** Where a drawing sits: the web view's width and the picture's height, in dp. */
data class Fit(val width: Float, val height: Float)

/** The desktop's floor: below 0.7 of its own size mermaid's 16px text drops under 11px, so it scrolls sideways instead. */
const val MIN_DIAGRAM_SCALE = 0.7f

/**
 * [drawing] in [room] dp of width: as wide as the room, up to its own width and never under
 * [MIN_DIAGRAM_SCALE] of it. The view never narrows past the room, so a small diagram centres in it;
 * one at its floor is wider than the room and scrolls.
 */
fun fit(drawing: Drawing, room: Float): Fit {
    val shown = room.coerceIn(drawing.width * MIN_DIAGRAM_SCALE, drawing.width)
    return Fit(maxOf(room, shown), ceil(shown * drawing.height / drawing.width))
}

/**
 * Diagrams drawn this run, by mode and source, so one scrolled back to or opened again shows at
 * once instead of as its code; and sources mermaid refused, which stay code with no web view made.
 * Main thread only.
 */
object Diagrams {
    private const val KEPT = 32

    private val drawn = object : LinkedHashMap<String, Drawing>(KEPT, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Drawing>) = size > KEPT
    }
    private val refused = object : LinkedHashMap<String, Unit>(KEPT, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Unit>) = size > KEPT
    }

    private fun key(source: String, dark: Boolean) = "${if (dark) "dark" else "light"}\n$source"

    fun drawn(source: String, dark: Boolean): Drawing? = drawn[key(source, dark)]

    fun keep(source: String, dark: Boolean, drawing: Drawing) { drawn[key(source, dark)] = drawing }

    /** Mermaid's parse does not depend on the mode, so a refusal holds for both. */
    fun refused(source: String): Boolean = refused.containsKey(source)

    fun refuse(source: String) { refused[source] = Unit }
}
