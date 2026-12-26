# Capacitor Source

This directory is the composition layer for the Capacitor deployment target.
[`index.tsx`](index.tsx) builds the app host configuration from adapters in
these focused
areas:

- [`billing/`](billing/) owns native purchases, RevenueCat bridge integration,
  subscription
  management, and the native-store contract tests.
- [`device/`](device/) owns app-lifecycle connection refresh, keyboard,
  network, camera
  scanning, the password keychain (Credential Manager on Android, iCloud
  Keychain on iOS), and status-bar integration.
- [`diagnostics/`](diagnostics/) owns the native Sentry configuration and the
  source-map
  release pipeline tests.
- [`files/`](files/) owns cache staging, native sharing, native cache/storage
  wipe (`clearNativeAppCache.ts`), and native file viewing.
- [`native/`](native/) owns the `TearleadsEngine` native Rust engine,
  keystore, and manifest store bridge (`tearleadsEnginePlugin.ts`,
  `capacitorNativeEngineClient.ts`, `capacitorNativeKeystore.ts`,
  `capacitorNativeManifestStore.ts`, `capacitorNativeManifestStoreState.ts`),
  host config wiring (`capacitorStorageHostOptions.ts`), and fail-closed boot
  recovery (`storageBootRecoveryState.ts`, `capacitorStorageBoot.tsx`).

Tests stay beside the adapter or native contract they cover; shared test kits,
fixtures, and release-script tests live under [`../tests/`](../tests/). Reusable
behavior
belongs in `app` or `@tearleads/client-sdk`; this package only composes those
facades with Capacitor plugins and must not become a reusable dependency.

[`scripts/buildWorker.ts`](../scripts/buildWorker.ts) copies the PDF.js worker
assets into `public/`.
