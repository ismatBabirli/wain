package com.wainhq.wain.net

import java.math.BigInteger
import java.security.MessageDigest

/**
 * Whether `url`'s host is one a server moved off with the relay switch
 * (#423): the old tunnel provider's zone, or a relay name since replaced.
 * Only those are ever rewritten under a saved server.
 */
fun migratable(url: String): Boolean {
    val host = socketUrl(url)?.let { httpOf(it) }?.substringAfter("://")?.substringBefore('/')?.substringBefore(':')?.lowercase()
        ?: return false
    return host.endsWith(".opentunnel.xyz") || host.contains(".relay.")
}

/**
 * The relay address a server with no relay identity yet derives from its
 * serve token, as `wss://` (#423): SHA-256 of `wain-relay-identity-v1\0`
 * and the token is the Ed25519 seed; the hostname is that key's id under
 * the default zone. Must match `hostname_for_token` in crates/wain-relay
 * and the iOS derivation in Connection.swift, which is why the public key
 * is derived by hand here: minSdk 26 offers no seeded Ed25519.
 */
fun derivedRelayUrl(token: String): String? {
    if (token.length != 64 || !token.all { it.isDigit() || it.lowercaseChar() in 'a'..'f' }) return null
    val seed = MessageDigest.getInstance("SHA-256")
        .digest("wain-relay-identity-v1\u0000$token".toByteArray())
    val pubkey = ed25519PublicKey(seed)
    val digest = MessageDigest.getInstance("SHA-256").digest(pubkey).copyOf(10)
    val alphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUV"
    val id = StringBuilder()
    var buffer = 0
    var bits = 0
    for (byte in digest) {
        buffer = (buffer shl 8) or (byte.toInt() and 0xff)
        bits += 8
        while (bits >= 5) {
            bits -= 5
            id.append(alphabet[(buffer shr bits) and 31])
        }
    }
    return "wss://" + id.toString().lowercase() + ".relay.wainhq.com"
}

/** RFC 8032's public key for `seed`: clamp SHA-512(seed)'s half, multiply the base point. */
private fun ed25519PublicKey(seed: ByteArray): ByteArray {
    val h = MessageDigest.getInstance("SHA-512").digest(seed)
    h[0] = (h[0].toInt() and 248).toByte()
    h[31] = (h[31].toInt() and 63 or 64).toByte()
    // Little-endian scalar.
    val scalar = BigInteger(1, h.copyOfRange(0, 32).reversedArray())
    val (x, y) = scalarMultiply(scalar, Curve.BASE_X, Curve.BASE_Y)
    val out = y.toByteArray(32, littleEndian = true)
    if (x.testBit(0)) out[31] = (out[31].toInt() or 0x80).toByte()
    return out
}

private val P: BigInteger = BigInteger.ONE.shiftLeft(255).subtract(BigInteger.valueOf(19))
private val D: BigInteger =
    BigInteger.valueOf(-121665).multiply(BigInteger.valueOf(121666).modInverse(P)).mod(P)
private object Curve {
    val BASE_Y: BigInteger = BigInteger.valueOf(4).multiply(BigInteger.valueOf(5).modInverse(P)).mod(P)
    val BASE_X: BigInteger

    init {
        // x² = (y² − 1) / (d·y² + 1), square root by the (p+3)/8 power, corrected by √−1.
        val xx = BASE_Y.pow(2).subtract(BigInteger.ONE)
            .multiply(D.multiply(BASE_Y.pow(2)).add(BigInteger.ONE).modInverse(P)).mod(P)
        var x = xx.modPow(P.add(BigInteger.valueOf(3)).divide(BigInteger.valueOf(8)), P)
        if (x.pow(2).subtract(xx).mod(P) != BigInteger.ZERO) {
            x = x.multiply(BigInteger.TWO.modPow(P.subtract(BigInteger.ONE).divide(BigInteger.valueOf(4)), P)).mod(P)
        }
        if (x.testBit(0)) x = P.subtract(x)
        BASE_X = x
    }
}

private fun scalarMultiply(scalar: BigInteger, bx: BigInteger, by: BigInteger): Pair<BigInteger, BigInteger> {
    var rx = BigInteger.ZERO
    var ry = BigInteger.ONE
    for (i in 254 downTo 0) {
        val doubled = add(rx, ry, rx, ry)
        rx = doubled.first
        ry = doubled.second
        if (scalar.testBit(i)) {
            val added = add(rx, ry, bx, by)
            rx = added.first
            ry = added.second
        }
    }
    return rx to ry
}

/** Edwards addition for −x² + y² = 1 + d·x²·y², affine, inverses and all. */
private fun add(x1: BigInteger, y1: BigInteger, x2: BigInteger, y2: BigInteger): Pair<BigInteger, BigInteger> {
    val xx = x1.multiply(x2).mod(P)
    val yy = y1.multiply(y2).mod(P)
    val t = D.multiply(xx).multiply(yy).mod(P)
    val x3 = x1.multiply(y2).add(x2.multiply(y1)).mod(P)
        .multiply(BigInteger.ONE.add(t).modInverse(P)).mod(P)
    val y3 = yy.add(xx).mod(P)
        .multiply(BigInteger.ONE.subtract(t).mod(P).modInverse(P)).mod(P)
    return x3 to y3
}

/** Big-endian bytes as little-endian, zero-padded to `length`. */
private fun BigInteger.toByteArray(length: Int, littleEndian: Boolean): ByteArray {
    val big = toByteArray()
    val out = ByteArray(length)
    for (i in big.indices) {
        val v = big[big.size - 1 - i].toInt() and 0xff
        out[i] = v.toByte()
    }
    return if (littleEndian) out else out.reversedArray()
}
