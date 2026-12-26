package com.tearleads.app

import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test
import java.lang.reflect.Modifier
import java.util.Base64

class TearleadsEnginePluginTest {
    @Test
    fun deriveNativeSqliteKeyRequiresCanonical32ByteBase64Or64Hex() {
        val raw = ByteArray(32) { it.toByte() }
        val base64Key = Base64.getEncoder().encodeToString(raw)
        assertArrayEquals(raw, deriveNativeSqliteKey(base64Key))

        val hexKey = raw.joinToString("") { String.format("%02x", it.toInt() and 0xff) }
        assertArrayEquals(raw, deriveNativeSqliteKey(hexKey))

        assertThrows(TearleadsEngineStorageException::class.java) {
            deriveNativeSqliteKey("weak-passphrase")
        }
        assertThrows(TearleadsEngineStorageException::class.java) {
            deriveNativeSqliteKey(" $base64Key ")
        }
        assertThrows(TearleadsEngineStorageException::class.java) {
            deriveNativeSqliteKey("a".repeat(63))
        }
    }

    private fun assertPluginSurface(
        plugin: Class<*>,
        expectedName: String,
        expectedMethods: List<String>,
    ) {
        val annotation = plugin.getAnnotation(CapacitorPlugin::class.java)
        assertEquals(expectedName, annotation?.name)
        val actual = plugin.declaredMethods
            .filter { it.isAnnotationPresent(PluginMethod::class.java) }
            .map { it.name }
            .sorted()
        assertEquals(expectedMethods, actual)
    }

    @Test
    fun exposesTheMethodsTheWebLayerCalls() {
        assertPluginSurface(
            TearleadsEnginePlugin::class.java,
            "TearleadsEngine",
            listOf(
                "engineRpc",
                "getCapabilities",
                "keystoreDelete",
                "keystoreEnsure",
                "keystoreUnwrap",
                "keystoreWrap",
                "manifestCreateIfAbsent",
                "manifestDelete",
                "manifestLoad",
                "manifestSave",
                "storageWipe",
            ),
        )
        assertPluginSurface(
            BackgroundSyncPlugin::class.java,
            "BackgroundSync",
            listOf("clearProfile", "getStatus", "publishProfile", "setPendingWriteCount"),
        )
    }

    @Test
    fun nativeJniBridgeExposesStaticExternalEntrypointsExpectedByCShim() {
        assertEquals(
            "com.tearleads.app.TearleadsNativeEngineBridge",
            TearleadsNativeEngineBridge::class.java.name,
        )
        val engineNativeMethods = TearleadsNativeEngineBridge::class.java.declaredMethods
            .filter { Modifier.isStatic(it.modifiers) && Modifier.isNative(it.modifiers) }
            .map { it.name }
            .sorted()
        assertEquals(
            listOf(
                "nativeAbiVersion",
                "nativeEngineCancelBackgroundSync",
                "nativeEngineClose",
                "nativeEngineEnableNativeSync",
                "nativeEngineOpenMemory",
                "nativeEngineOpenPersistent",
                "nativeEnginePollEvents",
                "nativeEngineProtoCall",
                "nativeEngineRunBackgroundSync",
            ),
            engineNativeMethods,
        )
    }
}
