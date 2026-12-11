package com.tearleads.app

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

internal data class TearleadsKeystoreEnsureResult(
    val keyId: String,
    val provider: String,
)

internal data class TearleadsKeystoreWrapResult(
    val algorithm: String,
    val ciphertextBase64: String,
    val ivBase64: String,
    val keyId: String,
    val provider: String,
)

internal interface TearleadsAndroidKeyBackend {
    fun ensureKey(alias: String): SecretKey
    fun getKey(alias: String): SecretKey?
    fun deleteKey(alias: String)
    fun deleteAllWithPrefix(prefix: String)
    fun encrypt(key: SecretKey, aad: ByteArray, plaintext: ByteArray): Pair<ByteArray, ByteArray>
    fun decrypt(key: SecretKey, iv: ByteArray, aad: ByteArray, ciphertextWithTag: ByteArray): ByteArray
}

internal class AndroidKeyStoreBackend : TearleadsAndroidKeyBackend {
    companion object {
        private const val ANDROID_KEYSTORE_PROVIDER = "AndroidKeyStore"
        private const val AES_GCM_TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_TAG_BITS = 128
    }

    private fun loadKeyStore(): KeyStore {
        return KeyStore.getInstance(ANDROID_KEYSTORE_PROVIDER).apply { load(null) }
    }

    override fun ensureKey(alias: String): SecretKey {
        getKey(alias)?.let { return it }
        val generator = KeyGenerator.getInstance(
            KeyProperties.KEY_ALGORITHM_AES,
            ANDROID_KEYSTORE_PROVIDER,
        )
        val spec = KeyGenParameterSpec.Builder(
            alias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setRandomizedEncryptionRequired(true)
            .build()
        generator.init(spec)
        return generator.generateKey()
    }

    override fun getKey(alias: String): SecretKey? {
        val keyStore = loadKeyStore()
        if (!keyStore.containsAlias(alias)) {
            return null
        }
        val entry = keyStore.getEntry(alias, null) as? KeyStore.SecretKeyEntry
            ?: throw TearleadsEngineStorageException(
                false,
                "Android Keystore entry for alias is not a SecretKey.",
            )
        return entry.secretKey
    }

    override fun deleteKey(alias: String) {
        val keyStore = loadKeyStore()
        if (keyStore.containsAlias(alias)) {
            keyStore.deleteEntry(alias)
        }
    }

    override fun deleteAllWithPrefix(prefix: String) {
        val keyStore = loadKeyStore()
        val aliases = keyStore.aliases().toList()
        for (alias in aliases) {
            if (alias.startsWith(prefix)) {
                keyStore.deleteEntry(alias)
            }
        }
    }

    override fun encrypt(
        key: SecretKey,
        aad: ByteArray,
        plaintext: ByteArray,
    ): Pair<ByteArray, ByteArray> {
        val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
        // Android Keystore enforces randomized encryption: never pass a caller IV.
        cipher.init(Cipher.ENCRYPT_MODE, key)
        if (aad.isNotEmpty()) {
            cipher.updateAAD(aad)
        }
        val iv = cipher.iv
            ?: throw TearleadsEngineStorageException(false, "Android Keystore omitted GCM IV.")
        val ciphertextWithTag = cipher.doFinal(plaintext)
        return iv to ciphertextWithTag
    }

    override fun decrypt(
        key: SecretKey,
        iv: ByteArray,
        aad: ByteArray,
        ciphertextWithTag: ByteArray,
    ): ByteArray {
        val cipher = Cipher.getInstance(AES_GCM_TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(GCM_TAG_BITS, iv))
        if (aad.isNotEmpty()) {
            cipher.updateAAD(aad)
        }
        return cipher.doFinal(ciphertextWithTag)
    }
}

/**
 * Native Android Keystore AES-256-GCM wrapping-key keystore.
 * Hardware-backed non-extractable keys never leave Android Keystore or cross
 * the Capacitor bridge into WebView JS.
 */
internal class TearleadsNativeKeystore(
    private val backend: TearleadsAndroidKeyBackend = AndroidKeyStoreBackend(),
) {
    companion object {
        const val PROVIDER_NAME = "android-keystore"
        const val ALGORITHM_NAME = "aes-256-gcm"
        const val ALIAS_PREFIX = "tearleads.local-keyring.v1."
        const val KEY_ID_PREFIX = "$PROVIDER_NAME:v1:"
        const val IV_BYTES = 12
        const val GCM_TAG_BYTES = 16
        const val MAX_AAD_BYTES = 16 * 1024
        const val MAX_PLAINTEXT_BYTES = 64 * 1024
        private val SCOPE_HASH_REGEX = Regex("^[0-9a-f]{64}$")
    }

    fun ensure(scopeHash: String): TearleadsKeystoreEnsureResult {
        validateScopeHash(scopeHash)
        val alias = aliasForScopeHash(scopeHash)
        try {
            backend.ensureKey(alias)
        } catch (error: TearleadsEngineStorageException) {
            throw error
        } catch (error: GeneralSecurityException) {
            throw TearleadsEngineStorageException(
                false,
                "Android Keystore key creation failed: ${error.message}",
                error,
            )
        }
        return TearleadsKeystoreEnsureResult(
            keyId = "$KEY_ID_PREFIX$scopeHash",
            provider = PROVIDER_NAME,
        )
    }

    fun wrap(
        keyId: String,
        aadBase64: String,
        plaintextBase64: String,
    ): TearleadsKeystoreWrapResult {
        val alias = aliasForKeyId(keyId)
        val aad = decodeCanonicalBase64(aadBase64, "aad", MAX_AAD_BYTES)
        val plaintext = decodeCanonicalBase64(plaintextBase64, "plaintext", MAX_PLAINTEXT_BYTES)
        try {
            val key = backend.getKey(alias)
                ?: throw TearleadsEngineStorageException(false, "Wrapping key is unavailable.")
            val (iv, ciphertextWithTag) = backend.encrypt(key, aad, plaintext)
            if (iv.size != IV_BYTES) {
                throw TearleadsEngineStorageException(
                    false,
                    "Android Keystore generated non-12-byte GCM IV.",
                )
            }
            val encoder = Base64.getEncoder()
            return TearleadsKeystoreWrapResult(
                algorithm = ALGORITHM_NAME,
                ciphertextBase64 = encoder.encodeToString(ciphertextWithTag),
                ivBase64 = encoder.encodeToString(iv),
                keyId = keyId,
                provider = PROVIDER_NAME,
            )
        } catch (error: TearleadsEngineStorageException) {
            throw error
        } catch (error: GeneralSecurityException) {
            throw TearleadsEngineStorageException(
                false,
                "Wrapped local secret could not be sealed.",
                error,
            )
        } finally {
            plaintext.fill(0)
        }
    }

    fun unwrap(
        keyId: String,
        aadBase64: String,
        ivBase64: String,
        ciphertextBase64: String,
    ): String {
        val alias = aliasForKeyId(keyId)
        val aad = decodeCanonicalBase64(aadBase64, "aad", MAX_AAD_BYTES)
        val iv = decodeCanonicalBase64(ivBase64, "iv", IV_BYTES)
        if (iv.size != IV_BYTES) {
            throw TearleadsEngineStorageException(
                true,
                "Wrapped local secret IV must be 12 bytes.",
            )
        }
        val ciphertextWithTag = decodeCanonicalBase64(
            ciphertextBase64,
            "ciphertext",
            MAX_PLAINTEXT_BYTES + GCM_TAG_BYTES,
        )
        if (ciphertextWithTag.size < GCM_TAG_BYTES) {
            throw TearleadsEngineStorageException(
                true,
                "Wrapped local secret ciphertext is truncated.",
            )
        }
        var plaintext: ByteArray? = null
        try {
            val key = backend.getKey(alias)
                ?: throw TearleadsEngineStorageException(false, "Wrapping key is unavailable.")
            plaintext = backend.decrypt(key, iv, aad, ciphertextWithTag)
            return Base64.getEncoder().encodeToString(plaintext)
        } catch (error: TearleadsEngineStorageException) {
            throw error
        } catch (error: GeneralSecurityException) {
            throw TearleadsEngineStorageException(
                false,
                "Wrapped local secret could not be unwrapped.",
                error,
            )
        } finally {
            plaintext?.fill(0)
        }
    }

    fun delete(scopeHash: String) {
        validateScopeHash(scopeHash)
        try {
            backend.deleteKey(aliasForScopeHash(scopeHash))
        } catch (error: TearleadsEngineStorageException) {
            throw error
        } catch (error: GeneralSecurityException) {
            throw TearleadsEngineStorageException(
                false,
                "Android Keystore delete failed: ${error.message}",
                error,
            )
        }
    }

    fun wipeAll() {
        try {
            backend.deleteAllWithPrefix(ALIAS_PREFIX)
        } catch (error: TearleadsEngineStorageException) {
            throw error
        } catch (error: GeneralSecurityException) {
            throw TearleadsEngineStorageException(
                false,
                "Android Keystore wipe failed: ${error.message}",
                error,
            )
        }
    }

    private fun aliasForScopeHash(scopeHash: String): String = "$ALIAS_PREFIX$scopeHash"

    private fun aliasForKeyId(keyId: String): String {
        if (!keyId.startsWith(KEY_ID_PREFIX)) {
            throw TearleadsEngineStorageException(true, "Wrapping key id is malformed.")
        }
        val scopeHash = keyId.removePrefix(KEY_ID_PREFIX)
        validateScopeHash(scopeHash)
        return aliasForScopeHash(scopeHash)
    }

    private fun validateScopeHash(scopeHash: String) {
        if (!SCOPE_HASH_REGEX.matches(scopeHash)) {
            throw TearleadsEngineStorageException(
                true,
                "scopeHash must be a 64-character lowercase hex digest.",
            )
        }
    }

    private fun decodeCanonicalBase64(encoded: String, label: String, maxBytes: Int): ByteArray {
        val maxEncodedChars = ((maxBytes + 2) / 3) * 4
        if (encoded.length > maxEncodedChars) {
            throw TearleadsEngineStorageException(true, "$label exceeds $maxBytes bytes.")
        }
        val decoded = try {
            Base64.getDecoder().decode(encoded)
        } catch (_: IllegalArgumentException) {
            throw TearleadsEngineStorageException(true, "$label must be valid canonical base64.")
        }
        if (Base64.getEncoder().encodeToString(decoded) != encoded) {
            throw TearleadsEngineStorageException(true, "$label must be valid canonical base64.")
        }
        if (decoded.size > maxBytes) {
            throw TearleadsEngineStorageException(true, "$label exceeds $maxBytes bytes.")
        }
        return decoded
    }
}
