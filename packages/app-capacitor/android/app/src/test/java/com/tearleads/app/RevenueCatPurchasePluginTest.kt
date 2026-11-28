package com.tearleads.app

import android.app.Activity
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.revenuecat.purchases.Offering
import com.revenuecat.purchases.Offerings
import com.revenuecat.purchases.Package
import com.revenuecat.purchases.PurchasesError
import com.revenuecat.purchases.PurchasesErrorCode
import com.revenuecat.purchases.models.StoreReplacementMode
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RevenueCatPurchasePluginTest {
    @Test
    fun preparedPackagesAreValidatedAndConsumedOnce() {
        val cache = PreparedPackageCache<String>()
        assertTrue(cache.replaceIfCurrent(cache.beginPreparation(), "solo", "solo-product"))
        assertTrue(cache.replaceIfCurrent(cache.beginPreparation(), "team", "team-product"))

        assertNull(cache.consume("solo", "solo-product") { it })
        assertEquals("team-product", cache.consume("team", "team-product") { it })
        assertNull(cache.consume("team", "team-product") { it })
    }

    @Test
    fun aMismatchedProductConsumesThePreparedPackage() {
        val cache = PreparedPackageCache<String>()
        assertTrue(cache.replaceIfCurrent(cache.beginPreparation(), "team", "team-product"))

        assertNull(cache.consume("team", "stale-product") { it })
        assertNull(cache.consume("team", "team-product") { it })
    }

    @Test
    fun clearingTheCacheInvalidatesAStalePreparedPackage() {
        val cache = PreparedPackageCache<String>()
        assertTrue(cache.replaceIfCurrent(cache.beginPreparation(), "team", "team-product"))

        cache.clear()

        assertNull(cache.consume("team", "team-product") { it })
    }

    @Test
    fun mapsEverySupportedReplacementMode() {
        val expected = mapOf(
            "WITHOUT_PRORATION" to StoreReplacementMode.WITHOUT_PRORATION,
            "WITH_TIME_PRORATION" to StoreReplacementMode.WITH_TIME_PRORATION,
            "CHARGE_FULL_PRICE" to StoreReplacementMode.CHARGE_FULL_PRICE,
            "CHARGE_PRORATED_PRICE" to StoreReplacementMode.CHARGE_PRORATED_PRICE,
            "DEFERRED" to StoreReplacementMode.DEFERRED,
        )

        expected.forEach { (name, mode) ->
            assertEquals(mode, revenueCatReplacementMode(name))
        }
    }

    @Test
    fun rejectsUnknownReplacementModes() {
        assertNull(revenueCatReplacementMode(null))
        assertNull(revenueCatReplacementMode("UNKNOWN"))
    }

    @Test
    fun exposesTheCapacitorPluginEntryPoints() {
        val plugin = RevenueCatPurchasePlugin::class.java
        val annotation = requireNotNull(
            plugin.getAnnotation(CapacitorPlugin::class.java),
        )
        assertEquals(
            "RevenueCatPurchase",
            annotation.name,
        )
        assertNotNull(plugin.getConstructor())
        assertTrue(
            plugin.getDeclaredMethod("assertConfigured", PluginCall::class.java)
                .isAnnotationPresent(PluginMethod::class.java),
        )
        assertTrue(
            plugin.getDeclaredMethod("preparePackage", PluginCall::class.java)
                .isAnnotationPresent(PluginMethod::class.java),
        )
        assertTrue(
            plugin.getDeclaredMethod("purchasePackage", PluginCall::class.java)
                .isAnnotationPresent(PluginMethod::class.java),
        )
    }

    @Test
    fun entryPointsFailClosedBeforeRevenueCatIsConfigured() {
        val plugin = RevenueCatPurchasePlugin(
            PreparedPackageCache(),
            { false },
            { null },
        )
        val prepare = RecordingPluginCall("preparePackage")
        val purchase = RecordingPluginCall("purchasePackage")
        val configuration = RecordingPluginCall("assertConfigured")

        plugin.assertConfigured(configuration)
        plugin.preparePackage(prepare)
        plugin.purchasePackage(purchase)

        assertEquals("bridge-invalid", configuration.rejectionCode)
        assertEquals("bridge-invalid", prepare.rejectionCode)
        assertEquals("bridge-invalid", purchase.rejectionCode)
    }

    @Test
    fun configurationAssertionResolvesForTheSharedRevenueCatInstance() {
        val call = RecordingPluginCall("assertConfigured")

        configuredPlugin().assertConfigured(call)

        assertTrue(call.resolved)
    }

    @Test
    fun prepareEntryPointRejectsMissingPackageIdentity() {
        val call = RecordingPluginCall("preparePackage")

        configuredPlugin().preparePackage(call)

        assertEquals("bridge-invalid", call.rejectionCode)
    }

    @Test
    fun purchaseEntryPointRejectsMalformedProductChanges() {
        val cache = PreparedPackageCache<Package>()
        assertTrue(
            cache.replaceIfCurrent(
                cache.beginPreparation(),
                "team",
                fakePackage("team", "team-product"),
            ),
        )
        val calls = listOf(
            purchaseCall(packageId = null),
            purchaseCall(productId = null),
            purchaseCall(oldProductIdentifier = "solo"),
            purchaseCall(replacementMode = "DEFERRED"),
            purchaseCall(oldProductIdentifier = "", replacementMode = "DEFERRED"),
            purchaseCall(oldProductIdentifier = "solo", replacementMode = "UNKNOWN"),
        )
        val plugin = configuredPlugin(cache)

        calls.forEach(plugin::purchasePackage)

        assertTrue(calls.all { it.rejectionCode == "bridge-invalid" })
        assertNull(cache.consume("team", "team-product") { it.product.id })
    }

    @Test
    fun purchaseEntryPointConsumesOnlyTheExactPreparedPackage() {
        val cache = PreparedPackageCache<Package>()
        assertTrue(
            cache.replaceIfCurrent(
                cache.beginPreparation(),
                "team",
                fakePackage("team", "team-product"),
            ),
        )
        val mismatch = purchaseCall(productId = "stale-product")
        val plugin = configuredPlugin(cache)

        plugin.purchasePackage(mismatch)

        assertEquals("bridge-invalid", mismatch.rejectionCode)
        assertNull(cache.consume("team", "team-product") { it.product.id })
    }

    @Test
    fun purchaseEntryPointFailsClosedWithoutAnActivity() {
        val cache = PreparedPackageCache<Package>()
        assertTrue(
            cache.replaceIfCurrent(
                cache.beginPreparation(),
                "team",
                fakePackage("team", "team-product"),
            ),
        )
        val call = purchaseCall()

        configuredPlugin(cache).purchasePackage(call)

        assertEquals("bridge-invalid", call.rejectionCode)
        assertNull(cache.consume("team", "team-product") { it.product.id })
    }

    @Test
    fun preparationForwardsRevenueCatOfferingErrors() {
        val error = PurchasesError(PurchasesErrorCode.NetworkError, "offline")
        val purchaseClient = RecordingPurchaseClient(
            Offerings(null, emptyMap()),
            error,
        )
        val plugin = RevenueCatPurchasePlugin(
            PreparedPackageCache(),
            { true },
            { Activity() },
            purchaseClient,
        )
        val call = prepareCall()

        plugin.preparePackage(call)

        assertEquals(error.code.code.toString(), call.rejectionCode)
        assertEquals(false, call.rejectionData?.get("userCancelled"))
    }

    @Test
    fun purchaseForwardsRevenueCatErrorsAndCancellationState() {
        val prepared = fakePackage("team", "team-product")
        val offering = Offering(
            "current",
            "Test offering",
            emptyMap(),
            listOf(prepared),
        )
        val offerings = Offerings(
            offering,
            mapOf(offering.identifier to offering),
        )
        val outcomes = listOf(
            PurchasesErrorCode.StoreProblemError to false,
            PurchasesErrorCode.PurchaseCancelledError to true,
        )

        outcomes.forEach { (code, userCancelled) ->
            val purchaseClient = RecordingPurchaseClient(offerings)
            val plugin = RevenueCatPurchasePlugin(
                PreparedPackageCache(),
                { true },
                { Activity() },
                purchaseClient,
                { true },
            )
            val purchase = purchaseCall()
            plugin.preparePackage(prepareCall())
            plugin.purchasePackage(purchase)

            val error = PurchasesError(code, "purchase failed")
            purchaseClient.fail(error, userCancelled)

            assertEquals(error.code.code.toString(), purchase.rejectionCode)
            assertEquals(
                userCancelled,
                purchase.rejectionData?.get("userCancelled"),
            )
        }
    }

    @Test
    fun successfulPurchaseUsesThePreparedPackageAndResolvesEntitlements() {
        val prepared = fakePackage("team", "team-product")
        val offering = Offering(
            "current",
            "Test offering",
            emptyMap(),
            listOf(prepared),
        )
        val purchaseClient = RecordingPurchaseClient(
            Offerings(offering, mapOf(offering.identifier to offering)),
        )
        val plugin = RevenueCatPurchasePlugin(
            PreparedPackageCache(),
            { true },
            { Activity() },
            purchaseClient,
            { true },
        )
        val prepare = prepareCall()
        val purchase = purchaseCall(
            oldProductIdentifier = "solo-product",
            replacementMode = "CHARGE_PRORATED_PRICE",
        )

        plugin.preparePackage(prepare)
        plugin.purchasePackage(purchase)

        assertTrue(prepare.resolved)
        assertEquals("solo-product", purchaseClient.purchaseParams?.oldProductId)
        assertEquals(
            StoreReplacementMode.CHARGE_PRORATED_PRICE,
            purchaseClient.purchaseParams?.replacementMode,
        )
        purchaseClient.complete(customerInfo("sync", "extra"))
        assertEquals(
            "{\"activeEntitlementIds\":[\"extra\",\"sync\"]}",
            purchase.resolution.toString(),
        )
    }

    @Test
    fun offeringsMatchBothPackageAndProductIdentity() {
        val packages = listOf(
            fakePackage("solo", "solo-product"),
            fakePackage("team", "team-product"),
        )

        assertEquals(
            packages[1],
            findRevenueCatPackage(packages, "team", "team-product"),
        )
        assertNull(findRevenueCatPackage(packages, "team", "stale-product"))
        assertNull(findRevenueCatPackage(packages, "missing", "team-product"))
    }

    @Test
    fun purchaseRejectsMismatchedExpectedAppUserId() {
        val prepared = fakePackage("team", "team-product")
        val offering = Offering(
            "current",
            "Test offering",
            emptyMap(),
            listOf(prepared),
        )
        val purchaseClient = RecordingPurchaseClient(
            Offerings(offering, mapOf(offering.identifier to offering)),
            currentAppUserId = "user-other",
        )
        val plugin = RevenueCatPurchasePlugin(
            PreparedPackageCache(),
            { true },
            { Activity() },
            purchaseClient,
            { true },
        )
        val purchase = purchaseCall(expectedAppUserId = "user-1")

        plugin.preparePackage(prepareCall())
        plugin.purchasePackage(purchase)

        assertEquals("bridge-invalid", purchase.rejectionCode)
        assertNull(purchaseClient.purchaseParams)

        // The mismatched attempt must also clear the prepared package so a
        // subsequent purchase without re-preparing is still refused.
        val retry = purchaseCall(expectedAppUserId = "user-other")
        plugin.purchasePackage(retry)
        assertEquals("bridge-invalid", retry.rejectionCode)
        assertNull(purchaseClient.purchaseParams)
    }

    @Test
    fun purchaseRejectsFinishingOrDestroyedActivity() {
        val prepared = fakePackage("team", "team-product")
        val offering = Offering(
            "current",
            "Test offering",
            emptyMap(),
            listOf(prepared),
        )
        val purchaseClient = RecordingPurchaseClient(
            Offerings(offering, mapOf(offering.identifier to offering)),
        )
        val plugin = RevenueCatPurchasePlugin(
            PreparedPackageCache(),
            { true },
            { Activity() },
            purchaseClient,
            { false },
        )
        val purchase = purchaseCall()

        plugin.preparePackage(prepareCall())
        plugin.purchasePackage(purchase)

        assertEquals("bridge-invalid", purchase.rejectionCode)
        assertNull(purchaseClient.purchaseParams)
    }

    @Test
    fun stalePrepareCompletionIsRejectedWhenSuperseded() {
        val solo = fakePackage("solo", "solo-product")
        val team = fakePackage("team", "team-product")
        val offering = Offering(
            "current",
            "Test offering",
            emptyMap(),
            listOf(solo, team),
        )
        val cache = PreparedPackageCache<Package>()
        val purchaseClient = RecordingPurchaseClient(
            Offerings(offering, mapOf(offering.identifier to offering)),
            deferOfferings = true,
        )
        val plugin = RevenueCatPurchasePlugin(
            cache,
            { true },
            { Activity() },
            purchaseClient,
            { true },
        )

        val firstPrepare = prepareCall("solo", "solo-product")
        val secondPrepare = prepareCall("team", "team-product")
        plugin.preparePackage(firstPrepare)
        plugin.preparePackage(secondPrepare)

        purchaseClient.deliverNextOfferings()
        assertEquals("bridge-invalid", firstPrepare.rejectionCode)

        purchaseClient.deliverNextOfferings()
        assertTrue(secondPrepare.resolved)
        assertNull(cache.consume("solo", "solo-product") { it.product.id })
        assertEquals(team, cache.consume("team", "team-product") { it.product.id })

        val thirdPrepare = prepareCall("solo", "solo-product")
        plugin.preparePackage(thirdPrepare)
        val prematurePurchase = purchaseCall("solo", "solo-product")
        plugin.purchasePackage(prematurePurchase)
        assertEquals("bridge-invalid", prematurePurchase.rejectionCode)

        purchaseClient.deliverNextOfferings()
        assertEquals("bridge-invalid", thirdPrepare.rejectionCode)
        assertNull(cache.consume("solo", "solo-product") { it.product.id })

        val fourthPrepare = prepareCall("solo", "solo-product")
        val fifthPrepare = prepareCall("team", "team-product")
        plugin.preparePackage(fourthPrepare)
        plugin.preparePackage(fifthPrepare)
        purchaseClient.failNextOfferings(
            PurchasesError(PurchasesErrorCode.NetworkError, "network error"),
        )
        assertEquals("bridge-invalid", fourthPrepare.rejectionCode)
        purchaseClient.deliverNextOfferings()
        assertTrue(fifthPrepare.resolved)
    }
}
