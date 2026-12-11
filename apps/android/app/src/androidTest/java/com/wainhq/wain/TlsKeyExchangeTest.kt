package com.wainhq.wain

import androidx.test.platform.app.InstrumentationRegistry
import com.wainhq.wain.net.http
import com.wainhq.wain.net.httpWith
import java.io.File
import java.security.KeyStore
import java.security.cert.CertificateFactory
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager
import okhttp3.Request
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test

/**
 * #457: the TLS every socket here goes through, the app's own `http`, offers the hybrid
 * X25519MLKEM768 key exchange. Reaches pq.cloudflareresearch.com, whose trace
 * names the group it got. Given `tlsUrls` (comma separated) and `tlsCa` (a PEM pushed to the
 * app's files dir), it also connects to each, for a scratch relay or server to log the group:
 *
 *     ./gradlew connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.class=com.wainhq.wain.TlsKeyExchangeTest \
 *       [-P….tlsUrls=https://relay.….sslip.io:8443/status -P….tlsCa=ca.pem]
 */
class TlsKeyExchangeTest {
    private val args = InstrumentationRegistry.getArguments()

    @Test fun theAppsClientGetsTheHybridGroup() {
        val trace = http.newCall(Request.Builder().url("https://pq.cloudflareresearch.com/cdn-cgi/trace").build())
            .execute().use { it.body!!.string() }
        assertTrue(trace, trace.lines().contains("kex=X25519MLKEM768"))
    }

    @Test fun scratchEndpointsAnswer() {
        val urls = args.getString("tlsUrls")?.split(',')?.filter { it.isNotBlank() }.orEmpty()
        assumeTrue(urls.isNotEmpty())
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val ca = File(context.filesDir, args.getString("tlsCa") ?: "ca.pem").inputStream().use {
            CertificateFactory.getInstance("X.509").generateCertificate(it)
        }
        val store = KeyStore.getInstance(KeyStore.getDefaultType()).apply { load(null); setCertificateEntry("ca", ca) }
        val trust = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply { init(store) }
            .trustManagers.single() as X509TrustManager
        // Only the trust moves: the factory is the app's own hybrid-first one, as `http` uses.
        val client = httpWith(trust)
        for (url in urls) {
            val code = client.newCall(Request.Builder().url(url).build()).execute().use { it.code }
            assertTrue("$url answered $code", code < 500 || code == 502)
        }
    }
}
