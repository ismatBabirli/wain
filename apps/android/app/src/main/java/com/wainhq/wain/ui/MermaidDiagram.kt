package com.wainhq.wain.ui

import android.annotation.SuppressLint
import android.content.Context
import android.content.res.AssetManager
import android.os.Handler
import android.os.Looper
import android.view.MotionEvent
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.onVisibilityChanged
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.coerceAtLeast
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import com.wainhq.wain.model.Diagrams
import com.wainhq.wain.model.Drawing
import com.wainhq.wain.model.fit
import java.io.ByteArrayInputStream
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * A ```mermaid fence drawn as its diagram, as GitHub and the desktop draw one (#109).
 *
 * The fence shows as its code until the diagram is drawn, and stays code where mermaid cannot
 * parse it or the phone has no web view. A web view is made only once the fence is on screen, and
 * mermaid, bundled in `assets/mermaid`, loads in it only where no drawing of this source is kept.
 */
@Composable
fun MermaidDiagram(source: String) {
    val dark = Wain.dark
    var drawing by remember(source, dark) { mutableStateOf(Diagrams.drawn(source, dark)) }
    var refused by remember(source) { mutableStateOf(Diagrams.refused(source)) }
    var seen by remember { mutableStateOf(false) }
    // Bumped when the view's renderer goes, for a fresh view in its place.
    var views by remember { mutableIntStateOf(0) }
    if (refused) {
        CodeBlock(source)
        return
    }
    Box(Modifier.fillMaxWidth().onVisibilityChanged(minFractionVisible = 0.01f) { if (it) seen = true }) {
        val shown = drawing
        BoxWithConstraints(
            (if (shown == null) Modifier.matchParentSize() else Modifier.fillMaxWidth())
                .well()
                .then(if (shown != null) Modifier.semantics { contentDescription = "Mermaid diagram" } else Modifier),
        ) {
            val room = if (constraints.hasBoundedWidth) (maxWidth - 16.dp).coerceAtLeast(1.dp) else (shown?.width ?: 320f).dp
            val size = shown?.let { fit(it, room.value) }
            // Until it is drawn the view sits under the code at the code's size, so mermaid lays
            // the diagram out at the width it will be shown at.
            val view = if (size != null) Modifier.size(size.width.dp, size.height.dp)
            else Modifier.size(room, (maxHeight - 24.dp).coerceAtLeast(1.dp))
            Box(Modifier.horizontalScroll(rememberScrollState()).padding(horizontal = 8.dp, vertical = 12.dp)) {
                if (seen) key(source, dark, views) {
                    DiagramView(source, dark, shown, view, onDrawn = {
                        Diagrams.keep(source, dark, it)
                        drawing = it
                    }, onRefused = {
                        Diagrams.refuse(source)
                        refused = true
                    }, onGone = { crashed ->
                        // Every web view shares one renderer, and the system takes it back to free
                        // memory, which says nothing about this source. Only a crash mid-draw blames
                        // it; a drawn one comes back from its kept SVG, which drew once already.
                        if (crashed && drawing == null) {
                            Diagrams.refuse(source)
                            refused = true
                        } else views++
                    })
                } else Spacer(view)
            }
        }
        if (shown == null) CodeBlock(source)
    }
}

@Composable
private fun DiagramView(
    source: String,
    dark: Boolean,
    kept: Drawing?,
    modifier: Modifier,
    onDrawn: (Drawing) -> Unit,
    onRefused: () -> Unit,
    onGone: (crashed: Boolean) -> Unit,
) {
    val drawn by rememberUpdatedState(onDrawn)
    val refused by rememberUpdatedState(onRefused)
    val gone by rememberUpdatedState(onGone)
    val job = remember(source, dark) {
        buildJsonObject {
            put("source", source)
            put("theme", if (dark) "dark" else "default")
            kept?.let { put("svg", it.svg) }
        }.toString()
    }
    val made = remember { arrayOfNulls<View>(1) }
    AndroidView(
        factory = { context ->
            val done = { d: Drawing? -> if (d != null) drawn(d) else refused() }
            // A phone with its web view disabled or mid-update throws here; the code stays.
            runCatching<View> { DiagramWebView(context, job, done) { gone(it) } }
                .getOrElse { Handler(Looper.getMainLooper()).post { done(null) }; View(context) }
                .also { made[0] = it }
        },
        // A web view rasters only the part of itself on screen when it last drew, and Compose
        // moving it draws nothing new, so a part scrolled into view showed stale pixels. A move
        // redraws it, which rasters what is now on screen.
        modifier = modifier.onGloballyPositioned { made[0]?.invalidate() },
        onRelease = {
            made[0] = null
            (it as? WebView)?.destroy()
        },
    )
}

private const val ORIGIN = "https://appassets.androidplatform.net"
private const val PAGE = "$ORIGIN/mermaid/diagram.html"
private val FILES = mapOf(
    "/mermaid/diagram.html" to "text/html",
    "/mermaid/diagram.js" to "text/javascript",
    "/mermaid/mermaid.tiny.js" to "text/javascript",
)

/**
 * The page in `assets/mermaid`, served from the host Android reserves for an app's own assets.
 * Nothing else loads, and the page never navigates.
 */
@SuppressLint("SetJavaScriptEnabled", "ViewConstructor")
private class DiagramWebView(context: Context, job: String, done: (Drawing?) -> Unit, gone: (crashed: Boolean) -> Unit) : WebView(context) {
    init {
        setBackgroundColor(android.graphics.Color.TRANSPARENT)
        isVerticalScrollBarEnabled = false
        isHorizontalScrollBarEnabled = false
        overScrollMode = OVER_SCROLL_NEVER
        isFocusable = false
        importantForAccessibility = IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        settings.javaScriptEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        addJavascriptInterface(DiagramBridge(job, done), "WainDiagram")
        webViewClient = DiagramClient(context.assets, gone)
        loadUrl(PAGE)
    }

    // A picture, not a page: a touch goes to the list around it, so it scrolls under the finger.
    override fun dispatchTouchEvent(event: MotionEvent) = false
}

/** What the page reads its job from and reports to. Called on the web view's own thread. */
private class DiagramBridge(private val job: String, private val done: (Drawing?) -> Unit) {
    private val main = Handler(Looper.getMainLooper())

    @JavascriptInterface
    fun job(): String = job

    @JavascriptInterface
    fun drawn(svg: String, width: Double, height: Double) {
        main.post { done(if (width > 0 && height > 0) Drawing(svg, width.toFloat(), height.toFloat()) else null) }
    }

    @JavascriptInterface
    fun failed() {
        main.post { done(null) }
    }
}

/** [gone] is told the view's renderer went, and whether it crashed or the system took it back. */
private class DiagramClient(private val assets: AssetManager, private val gone: (crashed: Boolean) -> Unit) : WebViewClient() {
    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
        val url = request.url
        val type = if ("${url.scheme}://${url.host}" == ORIGIN) FILES[url.path] else null
        return if (type != null) WebResourceResponse(type, "utf-8", assets.open(url.path!!.removePrefix("/")))
        else WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)))
    }

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true

    // Unhandled, a renderer going takes the whole app down with it. The view is dead either way.
    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        gone(detail.didCrash())
        return true
    }
}
