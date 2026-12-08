package com.wainhq.wain.model

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.wainhq.wain.net.http
import com.wainhq.wain.wire.Welcome
import com.wainhq.wain.wire.arr
import com.wainhq.wain.wire.get
import com.wainhq.wain.wire.str
import com.wainhq.wain.wire.wireJson
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Request

/**
 * The newest stable releases, read as the desktop's `servers.rs` reads them: the CLI's for a
 * `wain-serve`, the app's for Wain on a Mac.
 */
object Releases {
    var cli by mutableStateOf<String?>(null)
        private set
    var app by mutableStateOf<String?>(null)
        private set
    private var readAt = 0L

    /** R2's channel file and update feed, which release-cli.yml and release.yml write. */
    const val CLI_FILE = "https://downloads.wainhq.com/cli/stable.json"
    const val APP_FILE = "https://downloads.wainhq.com/updates/stable.json"
    /** The fallback until the repo goes private (#268): every release tag. */
    const val GITHUB = "https://api.github.com/repos/ismatbabirli/wain/releases?per_page=100"

    /** At most hourly: GitHub, the fallback, allows 60 unauthenticated reads an hour per address. */
    suspend fun refresh() {
        if (System.currentTimeMillis() - readAt < 3_600_000) return
        val found = withContext(Dispatchers.IO) {
            read { url ->
                runCatching {
                    http.newCall(Request.Builder().url(url).build()).execute().use { r -> if (r.isSuccessful) r.body?.string() else null }
                }.getOrNull()
            }
        } ?: return
        readAt = System.currentTimeMillis()
        cli = found.first
        app = found.second
    }

    /**
     * The newest stable CLI and app versions: R2's two files, or GitHub's tags where either cannot
     * be read. `get` fetches a URL's body, null on any failure.
     */
    fun read(get: (String) -> String?): Pair<String?, String?>? {
        fun json(url: String) = get(url)?.let { runCatching { wireJson.parseToJsonElement(it) }.getOrNull() }
        val cli = json(CLI_FILE)["version"].str
        val app = json(APP_FILE)["version"].str
        if (cli != null && app != null) return cli to app
        val tags = (json(GITHUB) ?: return null).arr.mapNotNull { it["tag_name"].str }
        return newest(tags, "cli-v") to newest(tags, "v")
    }

    /** The newest stable tag under `prefix`: a prerelease's `-` past the prefix rules it out, not `cli-v`'s. */
    fun newest(tags: List<String>, prefix: String): String? =
        tags.filter { it.startsWith(prefix) && '-' !in it.removePrefix(prefix) }.map { it.removePrefix(prefix) }
            .maxWithOrNull(::compareVersions)

    /** The release a server is behind, or null: a local or dev build is never offered one. */
    fun newer(w: Welcome?): String? {
        w ?: return null
        val (running, newest) = if (w.macApp) w.version to app else w.release to cli
        if (running == null || newest == null || !behind(running, newest)) return null
        return newest
    }

    /** Whether `running` is older than the stable `newest`. A beta sorts below its own release. */
    fun behind(running: String, newest: String): Boolean {
        val base = running.substringBefore('-')
        val c = compareVersions(newest, base)
        return c > 0 || (c == 0 && base != running)
    }

    /** Numeric, part by part: 0.10.0 is past 0.9.3. */
    fun compareVersions(a: String, b: String): Int {
        val x = a.split('.').map { it.toIntOrNull() ?: 0 }
        val y = b.split('.').map { it.toIntOrNull() ?: 0 }
        for (i in 0 until maxOf(x.size, y.size)) {
            val c = (x.getOrElse(i) { 0 }).compareTo(y.getOrElse(i) { 0 })
            if (c != 0) return c
        }
        return 0
    }
}
