import Capacitor
import SwiftUI

struct CapacitorView: UIViewControllerRepresentable {
    // BridgeViewController registers the app's own plugins.
    func makeUIViewController(context: Context) -> CAPBridgeViewController {
        BridgeViewController()
    }

    func updateUIViewController(_ viewController: CAPBridgeViewController, context: Context) {}
}
