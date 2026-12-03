package com.wainhq.wain.wire

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

// A server session's own browser (#168), as HEADLESS-PLAN.md's "The live view" puts it on the
// wire. The desktop's copy is `serverBrowser.ts`, the iPhone's `ServerBrowser.swift`.

/** A session's tabs and who drives them: `server_browser_tabs`, and each of `live_state.browsers`. */
@Serializable
data class ServerBrowserList(
    val sessionId: String,
    val tabs: List<BrowserTab> = emptyList(),
    val agentTab: Int? = null,
    val driver: BrowserDriver? = null,
)

@Serializable
data class BrowserTab(
    val id: Int,
    val url: String = "",
    val title: String = "",
    val loading: Boolean? = null,
    val opener: Int? = null,
    val dialog: PageDialog? = null,
    /** The drive here is on, or ended on, Google's refusal page (#209), until the next take. */
    val googleRefused: Boolean = false,
)

/** An `alert`, `confirm`, `prompt` or `beforeunload` the page holds open. */
@Serializable
data class PageDialog(val type: String = "", val message: String = "", val defaultPrompt: String? = null)

/** `id` is the driving connection's, which is how a phone knows the drive is its own. */
@Serializable
data class BrowserDriver(val id: Long, val device: String = "", val connected: Boolean? = null)

/** An agent's browser verb running (`verb`), or its run ending (null). */
@Serializable
data class BrowserDriven(val sessionId: String, val tab: Int? = null, val verb: String? = null)

@Serializable
data class FrameMeta(
    val deviceWidth: Double,
    val deviceHeight: Double,
    val pageScaleFactor: Double? = null,
    val offsetTop: Double? = null,
)

@Serializable
data class FrameHeader(val sessionId: String, val tab: Int, val seq: Long, val metadata: FrameMeta)

/** A frame's header and where its JPEG starts: `0xFE`, a u32 big-endian header length, the header, the JPEG. */
fun parseBrowserFrame(bytes: ByteArray): Pair<FrameHeader, Int>? {
    if (bytes.size < 5 || bytes[0] != 0xFE.toByte()) return null
    val length = (1..4).fold(0L) { n, i -> n shl 8 or (bytes[i].toLong() and 0xFF) }
    if (5 + length > bytes.size) return null
    val text = String(bytes, 5, length.toInt(), Charsets.UTF_8)
    val header = runCatching { wireJson.decodeFromString(FrameHeader.serializer(), text) }.getOrNull() ?: return null
    return header to 5 + length.toInt()
}

/** One input event as `server_browser_input` takes it: CSS pixels, CDP's modifier bits. */
sealed interface BrowserInput {
    data class Mouse(val action: String, val x: Double, val y: Double, val button: String?, val buttons: Int, val clickCount: Int) : BrowserInput
    data class Wheel(val x: Double, val y: Double, val deltaX: Double, val deltaY: Double) : BrowserInput
    /** A key with `text` types it as a keyboard does; Enter's `\r` is the server's. */
    data class Key(val action: String, val key: String, val code: String, val keyCode: Int, val text: String?) : BrowserInput
    data class Text(val text: String) : BrowserInput
    /** A keyboard's word still being composed, drawn underlined in the page; a `Text` after it replaces it. */
    data class Compose(val text: String) : BrowserInput

    val json: JsonObject get() = when (this) {
        is Mouse -> jsonOf("type" to "mouse", "action" to action, "x" to x, "y" to y, "button" to button,
            "buttons" to buttons, "clickCount" to clickCount, "modifiers" to 0).dropNulls()
        is Wheel -> jsonOf("type" to "wheel", "x" to x, "y" to y, "deltaX" to deltaX, "deltaY" to deltaY, "modifiers" to 0)
        is Key -> jsonOf("type" to "key", "action" to action, "key" to key, "code" to code, "keyCode" to keyCode,
            "text" to text, "modifiers" to 0).dropNulls()
        is Text -> jsonOf("type" to "text", "text" to text)
        is Compose -> jsonOf("type" to "compose", "text" to text, "selectionStart" to text.length, "selectionEnd" to text.length)
    }

    companion object {
        /** A tap where it lands: a press and a release. */
        fun tap(x: Double, y: Double): List<BrowserInput> = listOf(
            Mouse("down", x, y, "left", 1, 1),
            Mouse("up", x, y, "left", 0, 1),
        )

        /**
         * The soft keyboard's text as the page wants it. Return is a key, so a form submits; one
         * plain character is a key carrying its text, so a code box that jumps to its next digit
         * on keydown still does; anything longer, a paste or a character no key types, is text.
         */
        fun typed(text: String): List<BrowserInput> {
            if (text == "\n" || text == "\r") return press("Enter", "Enter", 13, "\r")
            val c = text.singleOrNull()
            if (c == null || c.code !in 32..126) return listOf(Text(text))
            val (code, keyCode) = when (c) {
                in 'a'..'z', in 'A'..'Z' -> "Key${c.uppercaseChar()}" to c.uppercaseChar().code
                in '0'..'9' -> "Digit$c" to c.code
                ' ' -> "Space" to 32
                else -> "" to 0
            }
            return press(text, code, keyCode, text)
        }

        val backspace: List<BrowserInput> = press("Backspace", "Backspace", 8, null)

        private fun press(key: String, code: String, keyCode: Int, text: String?): List<BrowserInput> = listOf(
            Key("down", key, code, keyCode, text),
            Key("up", key, code, keyCode, null),
        )

        /** Two wheels in a row are one: a swipe sends faster than a slow link answers. */
        fun coalesce(queue: MutableList<BrowserInput>, next: BrowserInput) {
            val last = queue.lastOrNull()
            if (next is Wheel && last is Wheel) {
                queue[queue.lastIndex] = last.copy(deltaX = last.deltaX + next.deltaX, deltaY = last.deltaY + next.deltaY)
            } else {
                queue.add(next)
            }
        }
    }
}

private fun JsonObject.dropNulls() = JsonObject(filterValues { it != kotlinx.serialization.json.JsonNull })

/**
 * A point on the drawn frame as CSS pixels in the page's viewport: the desktop's `toPage`.
 * `left`, `top`, `width` and `height` are where the frame is drawn, in the same space as `x`, `y`.
 */
fun pagePoint(x: Double, y: Double, left: Double, top: Double, width: Double, height: Double, meta: FrameMeta): Pair<Double, Double> {
    val scale = meta.pageScaleFactor?.takeIf { it > 0 } ?: 1.0
    val px = (x - left) / width * meta.deviceWidth
    val py = (y - top) / height * meta.deviceHeight - (meta.offsetTop ?: 0.0)
    return px / scale to py / scale
}

/** What a page draws while a server's browser is not ready yet (#169). */
sealed interface BrowserSetup {
    data class SettingUp(val percent: Int) : BrowserSetup
    /** `reason` is `disk`, `network`, `unsupported` or `other`. */
    data class Failed(val reason: String, val host: String?) : BrowserSetup

    /** No Retry where the machine itself is the reason. */
    val retries: Boolean get() = !(this is Failed && reason == "unsupported")

    /** The reason in a sentence, under "<name> couldn't set up its browser". */
    val because: String? get() = (this as? Failed)?.let {
        when (it.reason) {
            "disk" -> "Its disk is full."
            "network" -> it.host?.let { h -> "It couldn't reach $h." } ?: "It couldn't reach its download server."
            "unsupported" -> "This server's system isn't supported yet."
            else -> "Something went wrong while setting up."
        }
    }

    companion object {
        /** Said under an unsupported system, which machines are. */
        const val PLATFORMS = "The server browser runs on Linux and macOS (x86_64, arm64) and Windows (x86_64)."

        /**
         * A server's `server_browser_setup` answer for its browser, read leniently: null once it
         * is ready, while nothing fetches, and for a shape this build cannot spell.
         */
        fun of(browser: JsonElement?): BrowserSetup? = when (browser["state"].str) {
            "setting_up" -> SettingUp((browser["percent"].double ?: 0.0).let { if (it.isFinite()) Math.round(it).toInt() else 0 }.coerceIn(0, 99))
            "failed" -> Failed(
                browser["reason"].str?.takeIf { it in listOf("disk", "network", "unsupported") } ?: "other",
                browser["host"].str?.takeIf { it.isNotEmpty() },
            )
            else -> null
        }
    }
}

/** The agent's verb as a sentence after "Agent is": the desktop's `DOING`. */
val AGENT_DOING = mapOf(
    "open" to "opening a page", "back" to "going back", "forward" to "going forward", "reload" to "reloading the page",
    "close" to "closing the tab", "tabs" to "listing tabs", "tab_new" to "opening a tab", "tab_switch" to "switching tabs",
    "tab_close" to "closing a tab", "snapshot" to "reading the page", "click" to "clicking", "dbl_click" to "double-clicking",
    "focus" to "focusing a field", "hover" to "hovering", "type" to "typing", "fill" to "filling a field",
    "press" to "pressing a key", "check" to "ticking a box", "uncheck" to "unticking a box", "select" to "picking an option",
    "scroll" to "scrolling", "scroll_into_view" to "scrolling", "get" to "reading the page", "is" to "reading the page",
    "wait" to "waiting on the page", "screenshot" to "taking a screenshot", "eval" to "running a script",
    "console" to "reading the console", "errors" to "reading the page's errors", "set_viewport" to "resizing the page",
    "set_device" to "resizing the page", "zoom" to "zooming", "record_start" to "recording", "record_stop" to "saving a recording",
)

/**
 * The line the browser shows where Google refused the server's browser (#209): a task on a Mac
 * signs in. [mac] is a Mac among the machines, as they are listed; its name never breaks at a
 * hyphen. The desktop's is `googleRefusedLine`.
 */
fun googleRefusedLine(server: String, mac: String?): String =
    "Google won't sign you in on $server. Use a task on ${mac?.replace('-', '\u2011') ?: "a Mac"} instead."

/** The address without its scheme, `www.` or a bare root's slash, what a reader types. */
fun bareUrl(url: String): String = url.removePrefix("https://").removePrefix("http://").removePrefix("www.")
    .let { if (it.indexOf('/') == it.lastIndex) it.dropLast(1) else it }
