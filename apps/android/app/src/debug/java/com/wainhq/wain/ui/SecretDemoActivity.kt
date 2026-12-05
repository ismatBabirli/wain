package com.wainhq.wain.ui

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.systemBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import com.wainhq.wain.WainApplication
import com.wainhq.wain.model.SessionKey
import com.wainhq.wain.wire.AgentEvent
import com.wainhq.wain.wire.wireJson

/**
 * Three secrets one request asked together, drawn as a bot's chat draws its task's card, with
 * made-up names. Tap and type for the filled, declined and picker states.
 * `adb shell am start -n com.plorigo.wain/com.wainhq.wain.ui.SecretDemoActivity --ez dark false`
 * `--es machine "Dev server"` puts the task on another machine. Share answers through the server
 * `--es server <id>` names, and fails at once without one: stop that server (`kill -STOP`) to hold
 * the card on Sharing….
 */
class SecretDemoActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        Wain.dark = intent.getBooleanExtra("dark", Wain.dark)
        val machine = intent.getStringExtra("machine")
        val key = SessionKey(intent.getStringExtra("server") ?: "demo", "secret-demo-task")
        val store = (application as WainApplication).store
        store.asks[key] = asks(machine)
        val asker = SecretParty("secret-demo-task", null, "Add the Stripe paywall", machine, null)
        setContent {
            WainTheme {
                CompositionLocalProvider(LocalStore provides store) {
                    Box(Modifier.fillMaxSize().background(Wain.page)) {
                        val first = store.asks[key]?.firstOrNull()
                        Box(Modifier.systemBarsPadding().imePadding().verticalScroll(rememberScrollState()).padding(16.dp)) {
                            first?.let { AskCard(key, it, asker = asker) }
                        }
                    }
                }
            }
        }
    }
}

private fun asks(machine: String?): List<AgentEvent> {
    val task = machine?.let { ""","task":{"sessionId":"secret-demo-task","title":"Add the Stripe paywall","machine":"$it"}""" } ?: ""
    fun ask(id: String, name: String, saved: String = "") = AgentEvent.decode(wireJson.parseToJsonElement(
        """{"id":"secret-demo-$id","sessionId":"secret-demo-task","payload":{"type":"secret_requested","requestId":"secret-demo-$id",""" +
            """"name":"$name","label":"Payment keys","reason":"To test the paywall against Stripe's test mode.",""" +
            """"group":"secret-demo"$saved$task}}""",
    ))!!
    return listOf(
        ask("1", "STRIPE_SECRET_KEY", ""","closest":"STRIPE_SECRET_KEY","savedNames":["STRIPE_SECRET_KEY","STRIPE_TEST_KEY"]"""),
        ask("2", "STRIPE_WEBHOOK_SECRET"),
        ask("3", "REVENUECAT_API_KEY"),
    )
}
