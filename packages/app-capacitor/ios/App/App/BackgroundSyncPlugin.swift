import Capacitor
import Foundation

/// First-party Capacitor bridge exposing opt-in native iOS background sync
/// (`BGTaskScheduler` + exit-grace `drain`) backed by `BackgroundSyncCoordinator`.
@objc(BackgroundSyncPlugin)
final class BackgroundSyncPlugin: CAPPlugin, CAPBridgedPlugin {
    let identifier = "BackgroundSyncPlugin"
    let jsName = "BackgroundSync"
    let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "clearProfile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "publishProfile", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPendingWriteCount", returnType: CAPPluginReturnPromise)
    ]

    private let queue = DispatchQueue(
        label: "com.tearleads.app.background-sync-plugin",
        qos: .userInitiated
    )

    @objc func publishProfile(_ call: CAPPluginCall) {
        guard let profileJson = call.getString("profileJson"), !profileJson.isEmpty else {
            call.reject("profileJson is required.", "INVALID_ARGUMENT")
            return
        }
        runOnQueue(call) {
            try BackgroundSyncCoordinator.shared.publishProfile(profileJson: profileJson)
            call.resolve()
        }
    }

    @objc func clearProfile(_ call: CAPPluginCall) {
        runOnQueue(call) {
            try BackgroundSyncCoordinator.shared.clearProfile()
            call.resolve()
        }
    }

    @objc func setPendingWriteCount(_ call: CAPPluginCall) {
        guard let count = call.getInt("count") else {
            call.reject("count is required.", "INVALID_ARGUMENT")
            return
        }
        runOnQueue(call) {
            BackgroundSyncCoordinator.shared.setPendingWriteCount(count)
            call.resolve()
        }
    }

    @objc func getStatus(_ call: CAPPluginCall) {
        runOnQueue(call) {
            call.resolve(BackgroundSyncCoordinator.shared.statusPayload())
        }
    }

    private func runOnQueue(_ call: CAPPluginCall, _ work: @escaping () throws -> Void) {
        queue.async { [weak self] in
            guard self != nil else {
                call.reject("BackgroundSync plugin has been destroyed.", "PLUGIN_DESTROYED")
                return
            }
            do {
                try work()
            } catch let error as TearleadsEngineStorageError {
                switch error {
                case .validation(let message):
                    call.reject(message, "INVALID_ARGUMENT")
                case .io(let message):
                    call.reject(message, "STORAGE_ERROR")
                }
            } catch {
                call.reject(error.localizedDescription, "STORAGE_ERROR", error)
            }
        }
    }
}
