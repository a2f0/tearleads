package com.tearleads.app

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

internal class InMemoryAndroidKeyBackend : TearleadsAndroidKeyBackend {
    val keys = linkedMapOf<String, SecretKey>()
    var generateCount = 0
    private val rng = SecureRandom()

    override fun ensureKey(alias: String): SecretKey {
        keys[alias]?.let { return it }
        generateCount += 1
        val gen = KeyGenerator.getInstance("AES")
        gen.init(256, rng)
        val key = gen.generateKey()
        keys[alias] = key
        return key
    }

    override fun getKey(alias: String): SecretKey? = keys[alias]

    override fun deleteKey(alias: String) {
        keys.remove(alias)
    }

    override fun deleteAllWithPrefix(prefix: String) {
        val matching = keys.keys.filter { it.startsWith(prefix) }
        for (alias in matching) {
            keys.remove(alias)
        }
    }

    override fun encrypt(
        key: SecretKey,
        aad: ByteArray,
        plaintext: ByteArray,
    ): Pair<ByteArray, ByteArray> {
        val iv = ByteArray(12)
        rng.nextBytes(iv)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(128, iv))
        if (aad.isNotEmpty()) {
            cipher.updateAAD(aad)
        }
        return iv to cipher.doFinal(plaintext)
    }

    override fun decrypt(
        key: SecretKey,
        iv: ByteArray,
        aad: ByteArray,
        ciphertextWithTag: ByteArray,
    ): ByteArray {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(128, iv))
        if (aad.isNotEmpty()) {
            cipher.updateAAD(aad)
        }
        return cipher.doFinal(ciphertextWithTag)
    }
}

class TearleadsNativeKeystoreTest {
    private val scopeHash = "709086f343d3a5f10993b132259165d4145ed9f23e89ac59be14e137c4d91734"

    @Test
    fun ensureWrapUnwrapDeleteAndWipeAllRespectAliasPrefix() {
        val backend = InMemoryAndroidKeyBackend()
        backend.keys["unrelated.app.alias"] = SecretKeySpec(ByteArray(32) { 1 }, "AES")
        val keystore = TearleadsNativeKeystore(backend)

        val ensured = keystore.ensure(scopeHash)
        assertEquals("android-keystore", ensured.provider)
        assertEquals("android-keystore:v1:$scopeHash", ensured.keyId)
        assertEquals(1, backend.generateCount)

        // Calling ensure again reuses the existing non-extractable key.
        assertEquals(ensured, keystore.ensure(scopeHash))
        assertEquals(1, backend.generateCount)

        val aad = "{\"purpose\":\"account-root\",\"scope\":{\"accountId\":\"u1\",\"namespace\":\"ns\",\"signingFingerprint\":null}}".toByteArray(Charsets.UTF_8)
        val plaintext = ByteArray(32) { ((it * 7 + 3) and 0xFF).toByte() }
        val encoder = Base64.getEncoder()
        val decoder = Base64.getDecoder()

        val wrapped = keystore.wrap(
            keyId = ensured.keyId,
            aadBase64 = encoder.encodeToString(aad),
            plaintextBase64 = encoder.encodeToString(plaintext),
        )
        assertEquals("aes-256-gcm", wrapped.algorithm)
        assertEquals("android-keystore", wrapped.provider)
        assertEquals(12, decoder.decode(wrapped.ivBase64).size)
        assertEquals(plaintext.size + 16, decoder.decode(wrapped.ciphertextBase64).size)

        val unwrapped = keystore.unwrap(
            keyId = ensured.keyId,
            aadBase64 = encoder.encodeToString(aad),
            ivBase64 = wrapped.ivBase64,
            ciphertextBase64 = wrapped.ciphertextBase64,
        )
        assertArrayEquals(plaintext, decoder.decode(unwrapped))

        // Wrong AAD fails GCM authentication.
        assertThrows(TearleadsEngineStorageException::class.java) {
            keystore.unwrap(
                keyId = ensured.keyId,
                aadBase64 = encoder.encodeToString("{\"purpose\":\"sqlite\"}".toByteArray(Charsets.UTF_8)),
                ivBase64 = wrapped.ivBase64,
                ciphertextBase64 = wrapped.ciphertextBase64,
            )
        }

        // Tampered tag fails GCM authentication.
        val tampered = decoder.decode(wrapped.ciphertextBase64)
        tampered[tampered.size - 1] = (tampered[tampered.size - 1].toInt() xor 0x01).toByte()
        assertThrows(TearleadsEngineStorageException::class.java) {
            keystore.unwrap(
                keyId = ensured.keyId,
                aadBase64 = encoder.encodeToString(aad),
                ivBase64 = wrapped.ivBase64,
                ciphertextBase64 = encoder.encodeToString(tampered),
            )
        }

        keystore.delete(scopeHash)
        assertThrows(TearleadsEngineStorageException::class.java) {
            keystore.unwrap(
                keyId = ensured.keyId,
                aadBase64 = encoder.encodeToString(aad),
                ivBase64 = wrapped.ivBase64,
                ciphertextBase64 = wrapped.ciphertextBase64,
            )
        }

        keystore.ensure(scopeHash)
        keystore.wipeAll()
        assertEquals(listOf("unrelated.app.alias"), backend.keys.keys.toList())
    }

    @Test
    fun unwrapsCrossFormatWebCryptoAesGcmCiphertextPlusTagVector() {
        val backend = InMemoryAndroidKeyBackend()
        val alias = "${TearleadsNativeKeystore.ALIAS_PREFIX}$scopeHash"
        val wrapKey = ByteArray(32) { ((it * 11 + 5) and 0xFF).toByte() }
        backend.keys[alias] = SecretKeySpec(wrapKey, "AES")

        val keystore = TearleadsNativeKeystore(backend)
        val aad = "{\"purpose\":\"account-root\",\"scope\":{\"accountId\":\"user-42\",\"namespace\":\"tearleads.local-identity:default\",\"signingFingerprint\":\"abc123fingerprint\"}}".toByteArray(Charsets.UTF_8)
        val iv = byteArrayOf(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12)
        val ciphertextB64 = "VnpcR5hSr74T+v4dZoLQ2xVQAX/55X3h9X2ihmkulrMeHbGT9/Nl4b5zUS9FvI45"
        val expectedRootKey = ByteArray(32) { ((it * 7 + 3) and 0xFF).toByte() }

        val unwrapped = keystore.unwrap(
            keyId = "${TearleadsNativeKeystore.KEY_ID_PREFIX}$scopeHash",
            aadBase64 = Base64.getEncoder().encodeToString(aad),
            ivBase64 = Base64.getEncoder().encodeToString(iv),
            ciphertextBase64 = ciphertextB64,
        )
        assertArrayEquals(expectedRootKey, Base64.getDecoder().decode(unwrapped))
    }

    @Test
    fun rejectsMalformedScopeHashKeyIdIvAndBase64() {
        val keystore = TearleadsNativeKeystore(InMemoryAndroidKeyBackend())
        val validKeyId = "${TearleadsNativeKeystore.KEY_ID_PREFIX}$scopeHash"

        val badScope = assertThrows(TearleadsEngineStorageException::class.java) {
            keystore.ensure("short")
        }
        assertTrue(badScope.isValidation)

        assertThrows(TearleadsEngineStorageException::class.java) {
            keystore.wrap("other:v1:$scopeHash", "", "")
        }
        assertThrows(TearleadsEngineStorageException::class.java) {
            keystore.unwrap(validKeyId, "", "AAAA", "AAAAAAAAAAAAAAAAAAAAAA==")
        }
        assertThrows(TearleadsEngineStorageException::class.java) {
            keystore.unwrap(validKeyId, "", "AAAAAAAAAAAAAAAA", "AAAA")
        }
        assertThrows(TearleadsEngineStorageException::class.java) {
            keystore.delete("G".repeat(64))
        }
    }
}
