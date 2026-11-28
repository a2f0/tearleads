package com.tearleads.app

import com.getcapacitor.JSObject
import com.getcapacitor.PluginCall
import com.revenuecat.purchases.CustomerInfo
import com.revenuecat.purchases.EntitlementInfo
import com.revenuecat.purchases.EntitlementInfos
import com.revenuecat.purchases.Offerings
import com.revenuecat.purchases.OwnershipType
import com.revenuecat.purchases.Package
import com.revenuecat.purchases.PackageType
import com.revenuecat.purchases.PeriodType
import com.revenuecat.purchases.PresentedOfferingContext
import com.revenuecat.purchases.ProductType
import com.revenuecat.purchases.PurchaseParams
import com.revenuecat.purchases.PurchasesError
import com.revenuecat.purchases.Store
import com.revenuecat.purchases.VerificationResult
import com.revenuecat.purchases.interfaces.PurchaseCallback
import com.revenuecat.purchases.interfaces.ReceiveOfferingsCallback
import com.revenuecat.purchases.models.Price
import com.revenuecat.purchases.models.PurchaseState
import com.revenuecat.purchases.models.PurchaseType
import com.revenuecat.purchases.models.StoreProduct
import com.revenuecat.purchases.models.StoreTransaction
import org.json.JSONObject
import java.lang.reflect.Proxy
import java.util.Date

internal class RecordingPluginCall(
    methodName: String,
    data: JSObject = JSObject(),
) : PluginCall(
    null,
    "RevenueCatPurchase",
    "callback",
    methodName,
    data,
) {
    var rejectionCode: String? = null
    var rejectionData: JSObject? = null
    var resolution: JSObject? = null
    var resolved = false

    override fun reject(message: String?, code: String?, data: JSObject?) {
        rejectionCode = code
        rejectionData = data
    }

    override fun resolve(data: JSObject?) {
        resolution = data
        resolved = true
    }

    override fun resolve() {
        resolved = true
    }
}

internal class RecordingPurchaseClient(
    private val offerings: Offerings,
    private val offeringsError: PurchasesError? = null,
    private val currentAppUserId: String = "user-1",
    private val deferOfferings: Boolean = false,
) : RevenueCatPurchaseClient {
    var purchaseParams: PurchaseParams? = null
    private var purchaseCallback: PurchaseCallback? = null
    private val pendingOfferingsCallbacks = ArrayDeque<ReceiveOfferingsCallback>()

    override fun appUserId(): String = currentAppUserId

    override fun getOfferings(callback: ReceiveOfferingsCallback) {
        if (deferOfferings) {
            pendingOfferingsCallbacks.addLast(callback)
            return
        }
        offeringsError?.let {
            callback.onError(it)
            return
        }
        callback.onReceived(offerings)
    }

    fun deliverNextOfferings(customOfferings: Offerings = offerings) {
        val callback = pendingOfferingsCallbacks.removeFirst()
        offeringsError?.let {
            callback.onError(it)
            return
        }
        callback.onReceived(customOfferings)
    }

    fun failNextOfferings(error: PurchasesError) {
        pendingOfferingsCallbacks.removeFirst().onError(error)
    }

    override fun purchase(params: PurchaseParams, callback: PurchaseCallback) {
        purchaseParams = params
        purchaseCallback = callback
    }

    fun complete(customerInfo: CustomerInfo) {
        requireNotNull(purchaseCallback).onCompleted(
            storeTransaction(),
            customerInfo,
        )
    }

    fun fail(error: PurchasesError, userCancelled: Boolean) {
        requireNotNull(purchaseCallback).onError(error, userCancelled)
    }

    private fun storeTransaction(): StoreTransaction = StoreTransaction(
        "order-1",
        listOf("team-product"),
        ProductType.SUBS,
        0,
        "purchase-token",
        PurchaseState.PURCHASED,
        true,
        "signature",
        JSONObject(),
        PresentedOfferingContext("offering"),
        null,
        PurchaseType.GOOGLE_PURCHASE,
        null,
        null,
        null,
    )
}

internal fun fakePackage(packageId: String, productId: String): Package {
    lateinit var product: StoreProduct
    product = Proxy.newProxyInstance(
        StoreProduct::class.java.classLoader,
        arrayOf(StoreProduct::class.java),
    ) { _, method, _ ->
        when (method.name) {
            "getId", "getSku" -> productId
            "getName", "getTitle", "getDescription" -> "Test product"
            "getPresentedOfferingIdentifier" -> "offering"
            "getType" -> ProductType.SUBS
            "getPrice" -> Price("\$5.00", 5_000_000, "USD")
            "copyWithOfferingId", "copyWithPresentedOfferingContext" -> product
            "hashCode" -> System.identityHashCode(product)
            "toString" -> "FakeStoreProduct($productId)"
            else -> null
        }
    } as StoreProduct
    return Package(
        packageId,
        PackageType.MONTHLY,
        product,
        PresentedOfferingContext("offering"),
    )
}

internal fun configuredPlugin(
    cache: PreparedPackageCache<Package> = PreparedPackageCache(),
): RevenueCatPurchasePlugin = RevenueCatPurchasePlugin(
    cache,
    { true },
    { null },
)

internal fun purchaseCall(
    packageId: String? = "team",
    productId: String? = "team-product",
    oldProductIdentifier: String? = null,
    replacementMode: String? = null,
    expectedAppUserId: String? = null,
): RecordingPluginCall {
    val data = JSObject()
    packageId?.let { data.put("packageId", it) }
    productId?.let { data.put("productId", it) }
    oldProductIdentifier?.let { data.put("oldProductIdentifier", it) }
    replacementMode?.let { data.put("replacementMode", it) }
    expectedAppUserId?.let { data.put("expectedAppUserId", it) }
    return RecordingPluginCall("purchasePackage", data)
}

internal fun prepareCall(
    packageId: String = "team",
    productId: String = "team-product",
): RecordingPluginCall = RecordingPluginCall(
    "preparePackage",
    JSObject().put("packageId", packageId).put("productId", productId),
)

internal fun customerInfo(vararg entitlementIds: String): CustomerInfo {
    val date = Date(0)
    val entitlements = entitlementIds.associateWith { entitlementId ->
        EntitlementInfo(
            entitlementId,
            true,
            true,
            PeriodType.NORMAL,
            date,
            date,
            Date(Long.MAX_VALUE),
            Store.PLAY_STORE,
            "team-product",
            null,
            true,
            null,
            null,
            OwnershipType.PURCHASED,
            JSONObject(),
            VerificationResult.NOT_REQUESTED,
        )
    }
    return CustomerInfo(
        EntitlementInfos(entitlements, VerificationResult.NOT_REQUESTED),
        emptyMap(),
        emptyMap(),
        date,
        3,
        date,
        "user-1",
        null,
        null,
        JSONObject().put("subscriber", JSONObject()),
    )
}
