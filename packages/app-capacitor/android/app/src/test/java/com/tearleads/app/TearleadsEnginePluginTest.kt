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

    @Test
    fun exposesTheMethodsTheWebLayerCalls() {
        val plugin = TearleadsEnginePlugin::class.java
        assertEquals("TearleadsEngine", plugin.getAnnotation(CapacitorPlugin::class.java)?.name)
        val methods = plugin.declaredMethods
            .filter { it.isAnnotationPresent(PluginMethod::class.java) }
            .map { it.name }
            .sorted()
        assertEquals(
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
            methods,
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
                "nativeEngineClose",
                "nativeEngineOpenMemory",
                "nativeEngineOpenPersistent",
                "nativeEngineProtoCall",
            ),
            engineNativeMethods,
        )
    }
}
