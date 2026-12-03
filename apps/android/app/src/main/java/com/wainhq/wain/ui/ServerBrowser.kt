package com.wainhq.wain.ui

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.net.ConnectivityManager
import android.view.GestureDetector
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.outlined.CloudOff
import androidx.compose.material.icons.outlined.Keyboard
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.net.ConnState
import com.wainhq.wain.store.BrowserMetrics
import com.wainhq.wain.store.Store
import com.wainhq.wain.store.answerBrowserDialog
import com.wainhq.wain.store.browserEditable
import com.wainhq.wain.store.browserInput
import com.wainhq.wain.store.doneBrowser
import com.wainhq.wain.store.navBrowser
import com.wainhq.wain.store.onBrowserFrame
import com.wainhq.wain.store.resizeBrowser
import com.wainhq.wain.store.takeBrowser
import com.wainhq.wain.store.unwatchBrowser
import com.wainhq.wain.store.watchBrowser
import com.wainhq.wain.wire.BrowserInput
import com.wainhq.wain.wire.BrowserTab
import com.wainhq.wain.wire.FrameMeta
import com.wainhq.wain.wire.PageDialog
import com.wainhq.wain.wire.Payload
import com.wainhq.wain.wire.bareUrl
import com.wainhq.wain.wire.googleRefusedLine
import com.wainhq.wain.wire.pagePoint
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.max
import kotlin.math.min

/** What this phone calls itself on a drive: "Driving on Android". */
const val BROWSER_DEVICE = "Android"

/**
 * A server session's browser tab, live and full screen (#168): watched while the agent drives
 * it, driven once the reader takes over. A tap clicks where it lands, a swipe scrolls, and a
 * field raises the keyboard. Done is the only way back: closing the page leaves a drive held.
 */
@Composable
fun ServerBrowserPage(key: SessionKey, startTab: Int, close: () -> Unit) {
    Dialog(close, DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        BrowserPage(key, startTab, close)
    }
}

@Composable
private fun BrowserPage(key: SessionKey, startTab: Int, close: () -> Unit) {
    val store = LocalStore.current
    val context = LocalContext.current
    val density = LocalDensity.current.density
    val scope = rememberCoroutineScope()
    var tab by remember { mutableIntStateOf(startTab) }
    var stage by remember { mutableStateOf(IntSize.Zero) }
    var error by remember { mutableStateOf<String?>(null) }
    var raise by remember { mutableIntStateOf(0) }
    var menu by remember { mutableStateOf(false) }
    val prefs = remember { context.getSharedPreferences("browser", Context.MODE_PRIVATE) }
    var hint by remember { mutableStateOf(prefs.getBoolean("hint", true)) }
    // × on the Google-refused line: hidden until the next refusal or a Done, never for good.
    var refusalHidden by remember { mutableStateOf(false) }

    val b = store.browserState
    val list = b.lists[key]
    val page = list?.tabs?.firstOrNull { it.id == tab }
    val driving = b.drivingHere(key)
    val connected = store.serverState[key.server] == ConnState.Connected
    val name = store.name(key.server)
    val connection = store.connection(key.server)
    val refused = page?.googleRefused == true
    // The server forgets a refusal at a take; a Done still on it shows the line again.
    LaunchedEffect(refused) { if (!refused) refusalHidden = false }
    LaunchedEffect(driving) { refusalHidden = false }
    val inputs = remember { InputQueue(scope) }
    inputs.flush = { events -> store.connection(key.server)?.let { runCatching { store.browserInput(it, key, tab, events) } } }
    var known by remember { mutableStateOf(list?.tabs.orEmpty().associateBy { it.id }) }

    BackHandler(onBack = close)

    // Frames only while on screen and connected; the watch follows the stage.
    LaunchedEffect(tab, stage, connected) {
        val c = connection ?: return@LaunchedEffect
        if (!connected || stage.width == 0) return@LaunchedEffect
        delay(150)
        val metered = (context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager).isActiveNetworkMetered
        runCatching { store.watchBrowser(c, key, tab, stage.width, stage.height, if (metered) 50 else 75) }
    }
    DisposableEffect(tab) {
        onDispose { store.connection(key.server)?.let { c -> store.scope.launch { store.unwatchBrowser(c, key, tab) } } }
    }
    // A drive's page follows the stage, keyboard and rotation included, once it settles.
    LaunchedEffect(driving, tab, stage, connected) {
        val c = connection ?: return@LaunchedEffect
        if (!driving || !connected || stage.width == 0) return@LaunchedEffect
        delay(250)
        store.resizeBrowser(c, key, tab, metrics(stage, density))
    }
    // A popup opened while the reader drives is where they are, an OAuth window say; its closing goes back to its opener.
    LaunchedEffect(list?.tabs) {
        val tabs = list?.tabs.orEmpty()
        val popup = tabs.firstOrNull { it.opener == tab && it.id !in known }
        if (driving && popup != null) tab = popup.id
        else if (list != null && tabs.none { it.id == tab }) {
            val opener = known[tab]?.opener
            if (opener != null && tabs.any { it.id == opener }) tab = opener else close()
        }
        known = tabs.associateBy { it.id }
    }

    fun takeOver() {
        val c = connection ?: return
        error = null
        scope.launch {
            runCatching { store.takeBrowser(c, key, tab, metrics(stage, density), BROWSER_DEVICE) }
                .onFailure { error = sentence(it.message ?: "Couldn't take over") }
        }
    }
    fun handBack() {
        val c = connection ?: return
        error = null
        scope.launch { runCatching { store.doneBrowser(c, key) }.onFailure { error = sentence(it.message ?: "Couldn't hand back") } }
    }
    // A tap that focused a field raises the keyboard; the page says once it has moved focus.
    fun checkField() {
        val c = connection ?: return
        scope.launch {
            delay(120)
            if (store.browserEditable(c, key, tab)) raise++
        }
    }

    Column(Modifier.fillMaxSize().background(Wain.page).statusBarsPadding().navigationBarsPadding().imePadding()) {
        Row(Modifier.fillMaxWidth().height(64.dp).padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconSlot(Icons.Filled.Close, "Close", onClick = close)
            Column(Modifier.weight(1f).padding(start = 4.dp)) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    ServerGlyph(Wain.secondary, 14.dp)
                    Text(name, style = Wain.Font.body.copy(fontSize = 18.sp, lineHeight = 24.sp), maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                Text(subtitle(store, key, tab, driving, page), style = Wain.Font.footnote.copy(fontSize = 12.sp, lineHeight = 16.sp, color = Wain.secondary),
                    maxLines = 1, overflow = TextOverflow.Ellipsis)
            }
            Box {
                IconSlot(Icons.Filled.MoreVert, "More") { menu = true }
                DropdownMenu(menu, { menu = false }, containerColor = Wain.raised) {
                    for ((label, verb) in listOf("Back" to "back", "Reload" to "reload")) DropdownMenuItem(
                        { Text(label, style = Wain.Font.body.copy(color = if (driving) Wain.text else Wain.tertiary)) },
                        onClick = {
                            menu = false
                            connection?.let { c -> scope.launch { store.navBrowser(c, key, tab, verb) } }
                        },
                        enabled = driving && connected,
                    )
                    if (!driving) Text("Take over to go back or reload.", Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                        style = Wain.Font.footnote.copy(color = Wain.tertiary))
                }
            }
        }
        // The Google-refused line takes the passkey hint's slot, so the two never show at once.
        if (refused && !refusalHidden) {
            val mac = store.servers.firstOrNull { it.id != key.server && store.connection(it.id)?.welcome?.app == true }
            HintBar(googleRefusedLine(name, mac?.let { store.name(it.id) })) { refusalHidden = true }
        } else if (driving && hint) HintBar("Passkeys don't work here. Use a password and a code.") {
            hint = false
            prefs.edit().putBoolean("hint", false).apply()
        }
        Box(Modifier.weight(1f).fillMaxWidth().background(if (driving) Wain.page else Wain.well).onSizeChanged { stage = it }) {
            LiveStage(store, key, tab, driving && connected, raise, { inputs.push(it) }, ::checkField)
            if (!connected) Offline(store, key.server, name, driving)
        }
        error?.let {
            Text(it, Modifier.fillMaxWidth().padding(horizontal = 16.dp).padding(top = 8.dp), style = Wain.Font.footnote.copy(color = Wain.destructive))
        }
        if (driving) Row(
            Modifier.fillMaxWidth().background(Wain.page).padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Column(Modifier.weight(1f)) {
                Text("You're driving", style = Wain.Font.pill)
                val asksLogin = store.asks[key].orEmpty().any { it.payload is Payload.LoginRequested }
                Text(if (asksLogin) "The agent waits for this login" else if (store.items[key]?.busy == true) "The agent is paused" else "No agent is waiting",
                    style = Wain.Font.footnote.copy(color = Wain.secondary))
            }
            Box(Modifier.size(40.dp).clip(CircleShape).background(Wain.tile).clickable { raise++ }, Alignment.Center) {
                Icon(Icons.Outlined.Keyboard, "Keyboard", Modifier.size(20.dp), tint = Wain.text)
            }
            Box(
                Modifier.height(40.dp).clip(CircleShape).background(Wain.primary).alpha(if (connected) 1f else 0.45f)
                    .clickable(enabled = connected, onClick = ::handBack).padding(horizontal = 16.dp),
                Alignment.Center,
            ) { Text("Done", style = Wain.Font.pill.copy(color = Wain.onPrimary)) }
        } else Box(
            Modifier.padding(16.dp).fillMaxWidth().height(48.dp).clip(CircleShape).background(Wain.raised)
                .alpha(if (connected && page != null) 1f else 0.45f)
                .clickable(enabled = connected && page != null, onClick = ::takeOver),
            Alignment.Center,
        ) { Text("Take over", style = Wain.Font.pill) }
    }

    val dialog = page?.dialog
    if (driving && page != null && dialog != null) PageDialogCard(page, dialog) { accept, text ->
        connection?.let { c -> scope.launch { store.answerBrowserDialog(c, key, tab, accept, text) } }
    }
}

@Composable
private fun HintBar(text: String, dismiss: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().background(Wain.well).padding(start = 16.dp, end = 8.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(text, Modifier.weight(1f), style = Wain.Font.footnote.copy(color = Wain.secondary))
        Box(Modifier.size(32.dp).clip(CircleShape).clickable(onClick = dismiss), Alignment.Center) {
            Icon(Icons.Filled.Close, "Dismiss", Modifier.size(16.dp), tint = Wain.tertiary)
        }
    }
}

@Composable
private fun IconSlot(icon: androidx.compose.ui.graphics.vector.ImageVector, label: String, onClick: () -> Unit) {
    Box(Modifier.size(48.dp).clip(CircleShape).clickable(onClick = onClick), Alignment.Center) {
        Icon(icon, label, Modifier.size(24.dp), tint = Wain.text)
    }
}

/** Who has the page: the agent's verb, another device, or the address. */
private fun subtitle(store: Store, key: SessionKey, tab: Int, driving: Boolean, page: BrowserTab?): String {
    val b = store.browserState
    if (!driving) b.lists[key]?.driver?.let { return "Driving on ${it.device}" }
    if (!driving) b.doing(key, tab)?.let { return "Agent is $it" }
    return bareUrl(page?.url.orEmpty())
}

/** The stage in CSS pixels at the screen's own density, so the page is drawn 1:1. */
private fun metrics(stage: IntSize, density: Float) = BrowserMetrics(
    width = max(64, (stage.width / density).toInt()),
    height = max(64, (stage.height / density).toInt()),
    scale = density.toDouble().coerceIn(1.0, 4.0),
)

/** The last frame stays under it, dimmed, while the socket is gone. */
@Composable
private fun Offline(store: Store, server: String, name: String, driving: Boolean) {
    val reconnecting = store.online && store.serverState[server] !is ConnState.Failed
    Box(Modifier.fillMaxSize().background(Wain.page.copy(alpha = 0.55f)), Alignment.Center) {
        Column(
            Modifier.shadow(20.dp, RoundedCornerShape(Wain.Radius.lg)).clip(RoundedCornerShape(Wain.Radius.lg)).background(Wain.card)
                .padding(horizontal = 24.dp, vertical = 20.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (reconnecting) {
                Orb(OrbKind.Reconnecting, 24.dp, label = "Reconnecting")
                Text("Reconnecting to $name…", Modifier.padding(top = 4.dp), style = Wain.Font.pill)
                if (driving) Text("Your input is paused.", style = Wain.Font.footnote.copy(color = Wain.secondary))
            } else {
                Icon(Icons.Outlined.CloudOff, null, Modifier.size(28.dp), tint = Wain.secondary)
                Text("$name is offline", style = Wain.Font.pill)
                Text("Try again", Modifier.padding(top = 4.dp).clip(CircleShape).background(Wain.tile)
                    .clickable { store.retry(server) }.padding(horizontal = 16.dp, vertical = 8.dp), style = Wain.Font.pill)
            }
        }
    }
}

/** A page's `alert`, `confirm`, `prompt` or leave-page, answered by the reader driving. */
@Composable
private fun PageDialogCard(page: BrowserTab, dialog: PageDialog, answer: (Boolean, String?) -> Unit) {
    var text by remember(dialog) { mutableStateOf(dialog.defaultPrompt.orEmpty()) }
    val leave = dialog.type == "beforeunload"
    AlertDialog(
        onDismissRequest = {},
        containerColor = Wain.card,
        title = { Text(if (leave) "Leave this page?" else bareUrl(page.url).substringBefore('/'), style = Wain.Font.headline) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                if (!leave && dialog.message.isNotEmpty()) Text(dialog.message, style = Wain.Font.body)
                if (dialog.type == "prompt") OutlinedTextField(text, { text = it }, singleLine = true)
            }
        },
        confirmButton = {
            TextButton({ answer(true, if (dialog.type == "prompt") text else null) }) {
                Text(if (leave) "Leave" else "OK", style = Wain.Font.pill)
            }
        },
        dismissButton = if (dialog.type == "alert") null else {
            { TextButton({ answer(false, null) }) { Text("Cancel", style = Wain.Font.pill.copy(color = Wain.secondary)) } }
        },
    )
}

/** Input goes out in order, one call at a time; what queues meanwhile goes in the next, a run of swipes as one. */
private class InputQueue(private val scope: kotlinx.coroutines.CoroutineScope) {
    var flush: suspend (List<BrowserInput>) -> Unit = {}
    private val queue = mutableListOf<BrowserInput>()
    private var sending: Job? = null

    fun push(events: List<BrowserInput>) {
        events.forEach { BrowserInput.coalesce(queue, it) }
        if (sending?.isActive == true) return
        sending = scope.launch {
            while (queue.isNotEmpty()) {
                val batch = queue.toList()
                queue.clear()
                flush(batch)
            }
        }
    }
}

/** The frames, drawn straight from the socket rather than through Compose's state, and the reader's touches and keys while driving. */
@Composable
private fun LiveStage(store: Store, key: SessionKey, tab: Int, driving: Boolean, raise: Int, send: (List<BrowserInput>) -> Unit, tapped: () -> Unit) {
    val context = LocalContext.current
    val view = remember { StageView(context) }
    view.driving = driving
    view.send = send
    view.tapped = tapped
    DisposableEffect(tab) {
        val stop = store.onBrowserFrame(key, tab) { header, bitmap -> view.show(bitmap, header.metadata) }
        onDispose(stop)
    }
    LaunchedEffect(raise) { if (raise > 0 && driving) view.raiseKeyboard() }
    LaunchedEffect(driving) { if (!driving) view.lowerKeyboard() }
    AndroidView({ view }, Modifier.fillMaxSize())
}

/**
 * Draws the newest frame fitted to itself, top-aligned while driving, and turns touches into the
 * page's input: a tap clicks, a swipe scrolls. Watching, it pinches and pans locally instead. It
 * is also the keyboard's end of the page: nothing typed, a password included, stays on the phone.
 */
@SuppressLint("ViewConstructor")
private class StageView(context: Context) : View(context) {
    var driving = false
        set(value) {
            if (field != value) { field = value; zoom = 1f; panX = 0f; panY = 0f; invalidate() }
        }
    var send: (List<BrowserInput>) -> Unit = {}
    var tapped: () -> Unit = {}

    private var bitmap: Bitmap? = null
    private var meta: FrameMeta? = null
    private val paint = Paint(Paint.FILTER_BITMAP_FLAG)
    private val drawn = RectF()
    private var zoom = 1f
    private var panX = 0f
    private var panY = 0f
    /** A keyboard's word in progress, which a commit replaces. */
    private var composing = ""

    init {
        isFocusable = true
        isFocusableInTouchMode = true
        contentDescription = "Live page"
    }

    /** A hardware keyboard's keys, which reach the view rather than the input connection. */
    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        if (!driving) return super.onKeyDown(keyCode, event)
        key(event)
        return true
    }

    override fun onKeyUp(keyCode: Int, event: KeyEvent): Boolean = driving || super.onKeyUp(keyCode, event)

    private fun key(event: KeyEvent) {
        when (event.keyCode) {
            KeyEvent.KEYCODE_DEL -> send(BrowserInput.backspace)
            KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> send(BrowserInput.typed("\n"))
            else -> event.unicodeChar.takeIf { it > 0 }?.let { send(BrowserInput.typed(String(Character.toChars(it)))) }
        }
    }

    fun show(b: Bitmap, m: FrameMeta) {
        bitmap = b
        meta = m
        invalidate()
    }

    private fun layoutFrame() {
        val b = bitmap ?: return drawn.setEmpty()
        val fit = min(width / b.width.toFloat(), height / b.height.toFloat())
        val w = b.width * fit * zoom
        val h = b.height * fit * zoom
        val left = (width - w) / 2 + panX
        val top = (if (driving) 0f else (height - h) / 2) + panY
        drawn.set(left, top, left + w, top + h)
    }

    override fun onDraw(canvas: Canvas) {
        val b = bitmap ?: return
        layoutFrame()
        canvas.drawBitmap(b, null, drawn, paint)
    }

    private fun point(x: Float, y: Float): Pair<Double, Double>? {
        val m = meta ?: return null
        layoutFrame()
        if (drawn.isEmpty) return null
        return pagePoint(x.toDouble(), y.toDouble(), drawn.left.toDouble(), drawn.top.toDouble(), drawn.width().toDouble(), drawn.height().toDouble(), m)
    }

    private val gestures = GestureDetector(context, object : GestureDetector.SimpleOnGestureListener() {
        override fun onDown(e: MotionEvent) = true

        override fun onSingleTapUp(e: MotionEvent): Boolean {
            if (!driving) return false
            val (x, y) = point(e.x, e.y) ?: return true
            send(BrowserInput.tap(x, y))
            tapped()
            return true
        }

        override fun onScroll(e1: MotionEvent?, e2: MotionEvent, dx: Float, dy: Float): Boolean {
            if (driving) {
                val m = meta ?: return true
                val (x, y) = point(e2.x, e2.y) ?: return true
                // CSS pixels per view pixel, so the page moves with the finger.
                val k = m.deviceWidth / drawn.width() / (m.pageScaleFactor?.takeIf { it > 0 } ?: 1.0)
                send(listOf(BrowserInput.Wheel(x, y, dx * k, dy * k)))
            } else if (zoom > 1f) {
                panX -= dx
                panY -= dy
                invalidate()
            }
            return true
        }

        override fun onDoubleTap(e: MotionEvent): Boolean {
            if (driving) return false
            zoom = if (zoom > 1f) 1f else 2.5f
            panX = if (zoom > 1f) (width / 2f - e.x) * (zoom - 1) else 0f
            panY = if (zoom > 1f) (height / 2f - e.y) * (zoom - 1) else 0f
            invalidate()
            return true
        }
    })

    private val pinch = ScaleGestureDetector(context, object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
        override fun onScale(d: ScaleGestureDetector): Boolean {
            if (driving) return false
            val next = (zoom * d.scaleFactor).coerceIn(1f, 4f)
            panX = (panX - (d.focusX - width / 2f)) * (next / zoom) + (d.focusX - width / 2f)
            panY = (panY - (d.focusY - height / 2f)) * (next / zoom) + (d.focusY - height / 2f)
            if (next == 1f) { panX = 0f; panY = 0f }
            zoom = next
            invalidate()
            return true
        }
    })

    @SuppressLint("ClickableViewAccessibility")
    override fun onTouchEvent(event: MotionEvent): Boolean {
        pinch.onTouchEvent(event)
        if (!pinch.isInProgress) gestures.onTouchEvent(event)
        return true
    }

    private val ime get() = context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager

    fun raiseKeyboard() {
        requestFocus()
        ime.showSoftInput(this, 0)
    }

    fun lowerKeyboard() {
        ime.hideSoftInputFromWindow(windowToken, 0)
        composing = ""
    }

    override fun onCheckIsTextEditor() = driving

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection {
        outAttrs.inputType = EditorInfo.TYPE_CLASS_TEXT or EditorInfo.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        // Incognito: a password typed into the page is never learned by the keyboard.
        outAttrs.imeOptions = EditorInfo.IME_ACTION_GO or EditorInfo.IME_FLAG_NO_EXTRACT_UI or
            EditorInfo.IME_FLAG_NO_FULLSCREEN or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
        return object : BaseInputConnection(this, false) {
            override fun commitText(text: CharSequence, newCursorPosition: Int): Boolean {
                val s = text.toString()
                // A commit after a composition replaces it in the page, so it goes as text.
                if (composing.isNotEmpty()) send(listOf(BrowserInput.Text(s))) else if (s.isNotEmpty()) send(BrowserInput.typed(s))
                composing = ""
                return true
            }

            override fun setComposingText(text: CharSequence, newCursorPosition: Int): Boolean {
                composing = text.toString()
                send(listOf(BrowserInput.Compose(composing)))
                return true
            }

            override fun finishComposingText(): Boolean {
                if (composing.isNotEmpty()) send(listOf(BrowserInput.Text(composing)))
                composing = ""
                return true
            }

            override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
                repeat(beforeLength.coerceAtMost(64)) { send(BrowserInput.backspace) }
                return true
            }

            override fun sendKeyEvent(event: KeyEvent): Boolean {
                if (event.action == KeyEvent.ACTION_DOWN) key(event)
                return true
            }

            override fun performEditorAction(actionCode: Int): Boolean {
                send(BrowserInput.typed("\n"))
                return true
            }
        }
    }
}
