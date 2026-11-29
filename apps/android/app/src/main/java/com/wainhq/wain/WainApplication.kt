package com.wainhq.wain

import android.app.Application
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import com.wainhq.wain.push.Presence
import com.wainhq.wain.push.Push
import com.wainhq.wain.store.Analytics
import com.wainhq.wain.store.OpenIntoBot
import com.wainhq.wain.store.Store
import com.wainhq.wain.voice.Dictations
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

class WainApplication : Application() {
    lateinit var store: Store
        private set

    override fun onCreate() {
        super.onCreate()
        store = Store(this)
        Push.start(this, store)
        Presence.start(store)
        Dictations.start(this)
        OpenIntoBot.start(this)
        Analytics.start(this)
        ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
            private var poll: Job? = null

            // Coming back to the front reconnects whatever dropped, and PR marks poll only while on screen.
            override fun onStart(owner: LifecycleOwner) {
                store.resume()
                Analytics.activeDay()
                poll = store.scope.launch {
                    while (true) {
                        store.pollMarks()
                        delay(30_000)
                    }
                }
            }

            override fun onStop(owner: LifecycleOwner) {
                poll?.cancel()
            }
        })
    }
}
