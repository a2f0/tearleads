import XCTest
@testable import RevenueCatPurchaseState

final class RevenueCatPreparedPackageStoreTests: XCTestCase {
    @MainActor
    func testPreparationRequiresTheExactPackageAndProductIdentity() {
        let store = RevenueCatPreparedPackageStore<String>()
        let firstGeneration = store.beginPreparation()

        XCTAssertFalse(
            store.replaceIfExact(
                generation: firstGeneration,
                requestedPackageId: "team",
                requestedProductId: "team-product",
                candidatePackageId: "team",
                candidateProductId: "stale-product",
                value: "stale"
            )
        )
        XCTAssertNil(store.consume(packageId: "team", productId: "team-product"))
        let secondGeneration = store.beginPreparation()
        XCTAssertTrue(
            store.replaceIfExact(
                generation: secondGeneration,
                requestedPackageId: "team",
                requestedProductId: "team-product",
                candidatePackageId: "team",
                candidateProductId: "team-product",
                value: "prepared"
            )
        )
        XCTAssertEqual(
            store.consume(packageId: "team", productId: "team-product"),
            "prepared"
        )
    }

    @MainActor
    func testConsumesOnlyTheExactPackageAndProductOnce() {
        let store = RevenueCatPreparedPackageStore<String>()
        store.replace(packageId: "team", productId: "team-product", value: "prepared")

        XCTAssertNil(store.consume(packageId: "team", productId: "stale-product"))
        XCTAssertNil(store.consume(packageId: "team", productId: "team-product"))

        store.replace(packageId: "team", productId: "team-product", value: "prepared")
        XCTAssertEqual(
            store.consume(packageId: "team", productId: "team-product"),
            "prepared"
        )
        XCTAssertNil(store.consume(packageId: "team", productId: "team-product"))
    }

    @MainActor
    func testASecondPreparationReplacesEveryStalePackage() {
        let store = RevenueCatPreparedPackageStore<String>()
        store.replace(packageId: "solo", productId: "solo-product", value: "solo")
        store.replace(packageId: "team", productId: "team-product", value: "team")

        XCTAssertNil(store.consume(packageId: "solo", productId: "solo-product"))
        XCTAssertEqual(
            store.consume(packageId: "team", productId: "team-product"),
            "team"
        )
    }

    @MainActor
    func testClearInvalidatesThePreparedPackage() {
        let store = RevenueCatPreparedPackageStore<String>()
        store.replace(packageId: "solo", productId: "solo-product", value: "solo")

        store.clear()

        XCTAssertNil(store.consume(packageId: "solo", productId: "solo-product"))
    }

    @MainActor
    func testStalePreparationCompletionCannotOverwriteNewerPreparation() {
        let store = RevenueCatPreparedPackageStore<String>()
        let staleGeneration = store.beginPreparation()
        XCTAssertTrue(store.isCurrentGeneration(staleGeneration))
        let currentGeneration = store.beginPreparation()
        XCTAssertFalse(store.isCurrentGeneration(staleGeneration))
        XCTAssertTrue(store.isCurrentGeneration(currentGeneration))

        XCTAssertFalse(
            store.replaceIfExact(
                generation: staleGeneration,
                requestedPackageId: "solo",
                requestedProductId: "solo-product",
                candidatePackageId: "solo",
                candidateProductId: "solo-product",
                value: "solo"
            )
        )
        XCTAssertNil(store.consume(packageId: "solo", productId: "solo-product"))

        let nextGeneration = store.beginPreparation()
        XCTAssertNotEqual(currentGeneration, nextGeneration)
        XCTAssertTrue(
            store.replaceIfExact(
                generation: nextGeneration,
                requestedPackageId: "team",
                requestedProductId: "team-product",
                candidatePackageId: "team",
                candidateProductId: "team-product",
                value: "team"
            )
        )
        XCTAssertEqual(
            store.consume(packageId: "team", productId: "team-product"),
            "team"
        )
    }

    @MainActor
    func testStalePreparationCompletionIsRejectedAfterConsumeOrClear() {
        let store = RevenueCatPreparedPackageStore<String>()
        let beforeConsume = store.beginPreparation()
        _ = store.consume(packageId: "solo", productId: "solo-product")

        XCTAssertFalse(
            store.replaceIfExact(
                generation: beforeConsume,
                requestedPackageId: "solo",
                requestedProductId: "solo-product",
                candidatePackageId: "solo",
                candidateProductId: "solo-product",
                value: "solo"
            )
        )
        XCTAssertNil(store.consume(packageId: "solo", productId: "solo-product"))

        let beforeClear = store.beginPreparation()
        store.clear()
        XCTAssertFalse(
            store.replaceIfExact(
                generation: beforeClear,
                requestedPackageId: "team",
                requestedProductId: "team-product",
                candidatePackageId: "team",
                candidateProductId: "team-product",
                value: "team"
            )
        )
    }

    func testExpectedAppUserIdVerification() {
        XCTAssertTrue(
            matchesExpectedRevenueCatAppUserId(
                expectedAppUserId: nil,
                actualAppUserId: "user-1"
            )
        )
        XCTAssertTrue(
            matchesExpectedRevenueCatAppUserId(
                expectedAppUserId: "",
                actualAppUserId: "user-1"
            )
        )
        XCTAssertTrue(
            matchesExpectedRevenueCatAppUserId(
                expectedAppUserId: "user-1",
                actualAppUserId: "user-1"
            )
        )
        XCTAssertFalse(
            matchesExpectedRevenueCatAppUserId(
                expectedAppUserId: "user-1",
                actualAppUserId: "user-2"
            )
        )
    }
}
