package com.tearleads.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.nio.file.attribute.PosixFilePermissions

class TearleadsNativeManifestStoreTest {
    private val scopeHash = "709086f343d3a5f10993b132259165d4145ed9f23e89ac59be14e137c4d91734"
    private val secondScopeHash = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

    @Test
    fun loadCreateIfAbsentSaveDeleteAndWipeAll() {
        val root = Files.createTempDirectory("tearleads-manifest-test-").toFile()
        try {
            val keyringDir = File(root, "keyring")
            val store = TearleadsNativeManifestStore(keyringDir)

            assertNull(store.load(scopeHash))

            val firstJson = """{"format":"tearleads.local-keyring.manifest","version":1,"seq":1}"""
            val secondJson = """{"format":"tearleads.local-keyring.manifest","version":1,"seq":2}"""

            val created = store.createIfAbsent(scopeHash, firstJson)
            assertTrue(created.created)
            assertEquals(firstJson, created.manifestJson)
            assertEquals(firstJson, store.load(scopeHash))

            val manifestFile = File(keyringDir, "$scopeHash.json")
            assertEquals(
                PosixFilePermissions.fromString("rwx------"),
                Files.getPosixFilePermissions(keyringDir.toPath()),
            )
            assertEquals(
                PosixFilePermissions.fromString("rw-------"),
                Files.getPosixFilePermissions(manifestFile.toPath()),
            )

            // Second createIfAbsent preserves the existing manifest without overwriting.
            val raced = store.createIfAbsent(scopeHash, secondJson)
            assertFalse(raced.created)
            assertEquals(firstJson, raced.manifestJson)
            assertEquals(firstJson, store.load(scopeHash))

            // Explicit save replaces atomically.
            store.save(scopeHash, secondJson)
            assertEquals(secondJson, store.load(scopeHash))

            // Delete removes only the targeted scope.
            store.save(secondScopeHash, firstJson)
            store.delete(scopeHash)
            assertNull(store.load(scopeHash))
            assertEquals(firstJson, store.load(secondScopeHash))
            // Deleting an absent scope is an idempotent no-op.
            store.delete(scopeHash)

            // Wipe removes the entire keyring directory.
            store.wipeAll()
            assertFalse(keyringDir.exists())
            assertNull(store.load(secondScopeHash))
        } finally {
            tearleadsDeleteDirectoryRecursively(root)
        }
    }

    @Test
    fun rejectsMalformedInputsOversizedPayloadsAndSymlinks() {
        val root = Files.createTempDirectory("tearleads-manifest-sec-").toFile()
        try {
            val keyringDir = File(root, "keyring")
            val store = TearleadsNativeManifestStore(keyringDir)

            val badScope = assertThrows(TearleadsEngineStorageException::class.java) {
                store.load("../escape")
            }
            assertTrue(badScope.isValidation)

            assertThrows(TearleadsEngineStorageException::class.java) {
                store.save("ABCDEF" + "0".repeat(58), "{}")
            }
            assertThrows(TearleadsEngineStorageException::class.java) {
                store.save(scopeHash, "")
            }
            assertThrows(TearleadsEngineStorageException::class.java) {
                store.save(scopeHash, "[1,2,3]")
            }
            assertThrows(TearleadsEngineStorageException::class.java) {
                store.save(scopeHash, "not-json")
            }
            val oversized = """{"pad":"${"a".repeat(TearleadsNativeManifestStore.MAX_MANIFEST_BYTES)}"}"""
            assertThrows(TearleadsEngineStorageException::class.java) {
                store.save(scopeHash, oversized)
            }

            // Symlinked manifest file must be refused on load, save, and delete.
            keyringDir.mkdirs()
            val outsideFile = File(root, "outside.json")
            outsideFile.writeText("""{"secret":true}""")
            val symlinkFile = File(keyringDir, "$scopeHash.json").toPath()
            Files.createSymbolicLink(symlinkFile, outsideFile.toPath())

            assertThrows(TearleadsEngineStorageException::class.java) {
                store.load(scopeHash)
            }
            assertThrows(TearleadsEngineStorageException::class.java) {
                store.save(scopeHash, """{"a":1}""")
            }
            assertThrows(TearleadsEngineStorageException::class.java) {
                store.delete(scopeHash)
            }
            assertTrue(outsideFile.exists())

            // Symlinked keyring directory must be refused, and wipeAll only unlinks the symlink.
            val realTargetDir = File(root, "real-target").apply { mkdirs() }
            val sentinel = File(realTargetDir, "keep.txt").apply { writeText("keep") }
            val symlinkRoot = File(root, "linked-keyring")
            Files.createSymbolicLink(symlinkRoot.toPath(), realTargetDir.toPath())

            val symlinkStore = TearleadsNativeManifestStore(symlinkRoot)
            assertThrows(TearleadsEngineStorageException::class.java) {
                symlinkStore.load(scopeHash)
            }
            assertThrows(TearleadsEngineStorageException::class.java) {
                symlinkStore.save(scopeHash, """{"a":1}""")
            }
            symlinkStore.wipeAll()
            assertTrue(sentinel.exists())
        } finally {
            tearleadsDeleteDirectoryRecursively(root)
        }
    }
}
