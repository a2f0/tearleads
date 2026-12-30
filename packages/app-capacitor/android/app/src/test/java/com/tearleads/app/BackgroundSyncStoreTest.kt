package com.tearleads.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.nio.file.Files
import java.util.Base64

internal fun makeTestBackgroundSyncProfile(
    signingFingerprint: String = "fp-alice",
    authToken: String = "jwt-secret-token-v1",
    dbName: String = "/app-identity-fp-alice.db",
    transparencyTrustManifestJson: String? = null,
): BackgroundSyncProfile = BackgroundSyncProfile(
    apiOrigin = "https://api.example.test",
    appKind = "documents",
    authToken = authToken,
    blobKeyBase64 = Base64.getEncoder().encodeToString(ByteArray(32) { (it + 0x40).toByte() }),
    blobNamespace = "scope-$signingFingerprint",
    credentialsProtoBase64 = Base64.getEncoder().encodeToString("sync-creds-proto".toByteArray(Charsets.UTF_8)),
    dbName = dbName,
    deviceId = "dev-android-1",
    issuedAtMs = 1_700_000_000_000L,
    signingFingerprint = signingFingerprint,
    sqliteKey = Base64.getEncoder().encodeToString(ByteArray(32) { (it + 0x10).toByte() }),
    userId = "user-alice",
    transparencyTrustManifestJson = transparencyTrustManifestJson,
)

class BackgroundSyncStoreTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun sealsUnsealsUpdatesRenewedTokenAndClearsWithoutWritingPlaintext() {
        val keyBackend = InMemoryAndroidKeyBackend()
        val keystore = TearleadsNativeKeystore(keyBackend)
        val bgDir = File(tempFolder.root, "bg-sync")
        val store = BackgroundSyncStore(bgDir, keystore)

        assertFalse(store.hasProfile())
        assertNull(store.load())

        val profile = makeTestBackgroundSyncProfile()
        store.save(profile)
        assertTrue(store.hasProfile())

        // On-disk envelope MUST be ciphertext only: zero plaintext secrets.
        val onDiskText = File(bgDir, "profile.sealed").readText(Charsets.UTF_8)
        assertFalse(onDiskText.contains(profile.authToken))
        assertFalse(onDiskText.contains(profile.sqliteKey))
        assertFalse(onDiskText.contains(profile.blobKeyBase64))
        assertFalse(onDiskText.contains(profile.credentialsProtoBase64))

        assertEquals(profile, store.load())

        assertTrue(store.updateRenewedAuthToken("fp-alice", "jwt-secret-token-v2", nowMs = 1_700_000_050_000L))
        val renewed = store.load()!!
        assertEquals("jwt-secret-token-v2", renewed.authToken)
        assertEquals(1_700_000_050_000L, renewed.issuedAtMs)

        // Mismatched fingerprint is rejected without altering the profile.
        assertFalse(store.updateRenewedAuthToken("fp-bob", "jwt-bob"))
        assertEquals("jwt-secret-token-v2", store.load()!!.authToken)

        // Clear removes file and keystore key; subsequent update cannot resurrect it.
        store.clear()
        assertFalse(store.hasProfile())
        assertNull(store.load())
        assertTrue(keyBackend.keys.isEmpty())
        assertFalse(store.updateRenewedAuthToken("fp-alice", "jwt-resurrected"))
        assertFalse(store.hasProfile())
    }

    @Test
    fun rejectsMalformedProfilesOversizedPayloadsAndSymlinksAndDeletesKeyEvenWhenUnlinkFails() {
        val keyBackend = InMemoryAndroidKeyBackend()
        val keystore = TearleadsNativeKeystore(keyBackend)
        val bgDir = File(tempFolder.root, "bg-sync-sec")
        val store = BackgroundSyncStore(bgDir, keystore)

        assertThrows(TearleadsEngineStorageException::class.java) {
            store.save(makeTestBackgroundSyncProfile(authToken = ""))
        }
        assertThrows(TearleadsEngineStorageException::class.java) {
            store.save(makeTestBackgroundSyncProfile(transparencyTrustManifestJson = "   "))
        }
        val nonStringManifestJson = String(makeTestBackgroundSyncProfile().toJsonBytes(), Charsets.UTF_8)
            .replace("}", ""","transparencyTrustManifestJson":123}""")
        assertThrows(TearleadsEngineStorageException::class.java) {
            BackgroundSyncProfile.fromJson(nonStringManifestJson)
        }
        val withManifest = makeTestBackgroundSyncProfile(
            transparencyTrustManifestJson = """{"version":1,"tier":"local"}""",
        )
        store.save(withManifest)
        assertEquals(withManifest, store.load())

        // Pre-manifest v1 sealed envelopes are rejected on upgrade; re-saving recovers cleanly.
        val envelopeFile = File(bgDir, "profile.sealed")
        envelopeFile.writeText(
            envelopeFile.readText(Charsets.UTF_8).replace("\"version\":2", "\"version\":1"),
            Charsets.UTF_8,
        )
        assertThrows(TearleadsEngineStorageException::class.java) { store.load() }
        store.save(withManifest)
        assertEquals(withManifest, store.load())
        val oversizedCreds = Base64.getEncoder().encodeToString(ByteArray(BackgroundSyncStore.MAX_PLAINTEXT_BYTES))
        assertThrows(TearleadsEngineStorageException::class.java) {
            store.save(makeTestBackgroundSyncProfile().copy(credentialsProtoBase64 = oversizedCreds))
        }

        // Seed a wrapping key, then replace profile.sealed with a symlink:
        // clear() must refuse to delete the symlink target AND still delete the wrapping key.
        store.save(makeTestBackgroundSyncProfile())
        val sealedPath = File(bgDir, "profile.sealed").toPath()
        Files.delete(sealedPath)
        val outside = File(tempFolder.root, "outside.sealed").apply { writeText("{}") }
        Files.createSymbolicLink(sealedPath, outside.toPath())

        assertThrows(TearleadsEngineStorageException::class.java) { store.load() }
        assertThrows(TearleadsEngineStorageException::class.java) {
            store.save(makeTestBackgroundSyncProfile())
        }
        assertThrows(TearleadsEngineStorageException::class.java) { store.clear() }
        assertTrue(outside.exists())
        assertTrue("Keystore wrapping key must be wiped even when unlink throws", keyBackend.keys.isEmpty())
    }
}
