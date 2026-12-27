import Capacitor

final class BridgeViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(RevenueCatPurchasePlugin())
        bridge?.registerPluginInstance(SubscriptionManagementPlugin())
        bridge?.registerPluginInstance(PasswordKeychainPlugin())
        bridge?.registerPluginInstance(BackgroundAudioPlugin())
        bridge?.registerPluginInstance(BackgroundSyncPlugin())
        bridge?.registerPluginInstance(TearleadsEnginePlugin())
    }
}
