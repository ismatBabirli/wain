package com.wainhq.wain.ui

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.os.Bundle
import android.util.Base64
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import com.wainhq.wain.WainApplication
import com.wainhq.wain.model.BotItem
import com.wainhq.wain.model.Shot
import com.wainhq.wain.model.botShots
import com.wainhq.wain.wire.ImageRef
import java.io.ByteArrayOutputStream

/**
 * A bot's chat holding a picture the reader sent and two replies with pictures of their own, the
 * viewer wired as [BotChatScreen] wires it: a picture in a reply pages through that reply's
 * pictures alone, and the reader's own through theirs.
 * `adb shell am start -n com.plorigo.wain/com.wainhq.wain.ui.BotMediaDemoActivity --ez dark false`
 */
class BotMediaDemoActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Wain.dark = intent.getBooleanExtra("dark", Wain.dark)
        val store = (application as WainApplication).store
        setContent { WainTheme { CompositionLocalProvider(LocalStore provides store) { Demo() } } }
    }
}

/** A flat picture with its label drawn big, so the viewer shows which one is open. */
private fun picture(w: Int, h: Int, color: Int, label: String): String {
    val bitmap = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(bitmap)
    canvas.drawColor(color)
    val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        this.color = android.graphics.Color.WHITE
        textSize = w / 8f
        textAlign = Paint.Align.CENTER
    }
    canvas.drawText(label, w / 2f, h / 2f - (paint.descent() + paint.ascent()) / 2, paint)
    val out = ByteArrayOutputStream()
    bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
    return "data:image/png;base64," + Base64.encodeToString(out.toByteArray(), Base64.NO_WRAP)
}

private fun items(): List<BotItem> {
    val sent = ImageRef(url = picture(600, 400, 0xFF57534E.toInt(), "sent"))
    val before = picture(900, 560, 0xFF7F1D1D.toInt(), "1 · before")
    val after = picture(900, 560, 0xFF14532D.toInt(), "2 · after")
    val phone = picture(390, 760, 0xFF1E3A8A.toInt(), "3 · phone")
    val settings = picture(900, 600, 0xFF4C1D95.toInt(), "settings")
    return listOf(
        BotItem.User(
            "u",
            "Check the Linear sync retry.\n1. Simulate a lost connection.\n2. Check that the cursor survives.\n3. Add a regression test.\n4. Open a PR with the results.",
            listOf(sent),
            null,
            null,
        ),
        BotItem.Assistant(
            "r1",
            "It is. Before the fix the button was clipped:\n\n![before]($before)\n\n" +
                "After it, on a desktop window:\n\n![after]($after)\n\nAnd on a phone:\n\n![phone]($phone)",
            null,
        ),
        BotItem.Assistant("r2", "The settings page, from the next check:\n\n![settings]($settings)", null),
    )
}

@Composable
private fun Demo() {
    val items = remember { items() }
    var gallery by remember { mutableStateOf<Pair<List<Shot>, Int>?>(null) }
    CompositionLocalProvider(
        LocalOpenImage provides { ref: ImageRef ->
            val shots = botShots(items, ref) ?: listOf(Shot(ref, "Image", ref.path ?: ref.url))
            gallery = shots to shots.indexOfFirst { it.ref == ref }.coerceAtLeast(0)
        },
    ) {
        Box(Modifier.fillMaxSize().background(Wain.page)) {
            LazyColumn(
                Modifier.fillMaxSize().systemBarsPadding(),
                contentPadding = PaddingValues(Wain.Space.l),
                verticalArrangement = Arrangement.spacedBy(Wain.Space.l),
            ) {
                items(items, key = { it.id }) { item ->
                    when (item) {
                        is BotItem.User -> BotUserBubble(item.text, item.images)
                        is BotItem.Assistant -> ReplyBubble(item.text)
                        else -> {}
                    }
                }
            }
            gallery?.let { (shots, at) -> ImageViewer(shots, at) { gallery = null } }
        }
    }
}
