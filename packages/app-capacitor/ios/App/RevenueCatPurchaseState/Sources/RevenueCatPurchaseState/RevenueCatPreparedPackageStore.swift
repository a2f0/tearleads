@MainActor
final class RevenueCatPreparedPackageStore<Value> {
    private struct Entry {
        let productId: String
        let value: Value
    }

    private var entries: [String: Entry] = [:]
    private var generation: UInt64 = 0

    func beginPreparation() -> UInt64 {
        generation &+= 1
        entries.removeAll(keepingCapacity: true)
        return generation
    }

    func isCurrentGeneration(_ generation: UInt64) -> Bool {
        self.generation == generation
    }

    func clear() {
        generation &+= 1
        entries.removeAll(keepingCapacity: true)
    }

    func replace(packageId: String, productId: String, value: Value) {
        clear()
        entries[packageId] = Entry(productId: productId, value: value)
    }

    @discardableResult
    func replaceIfExact(
        generation: UInt64,
        requestedPackageId: String,
        requestedProductId: String,
        candidatePackageId: String,
        candidateProductId: String,
        value: Value
    ) -> Bool {
        guard generation == self.generation else {
            return false
        }
        guard requestedPackageId == candidatePackageId,
              requestedProductId == candidateProductId else {
            return false
        }
        // `replace` calls `clear()`, advancing `generation` so a duplicate
        // callback with the same generation cannot overwrite this entry.
        replace(
            packageId: candidatePackageId,
            productId: candidateProductId,
            value: value
        )
        return true
    }

    func consume(packageId: String, productId: String) -> Value? {
        generation &+= 1
        guard let entry = entries.removeValue(forKey: packageId),
              entry.productId == productId else {
            return nil
        }
        return entry.value
    }
}

func matchesExpectedRevenueCatAppUserId(
    expectedAppUserId: String?,
    actualAppUserId: String
) -> Bool {
    guard let expectedAppUserId, !expectedAppUserId.isEmpty else {
        return true
    }
    return actualAppUserId == expectedAppUserId
}
