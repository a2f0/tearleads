# Capacitor Source

This directory is the composition layer for the Capacitor deployment target.
[`index.tsx`](index.tsx) builds the app host configuration from adapters in
these focused
areas:

- [`billing/`](billing/) owns native purchases, RevenueCat bridge integration,
  subscription
  management, and the native-store contract tests.
- [`database/`](database/) owns the WebView SQLite worker runtime adapter
  (`capacitorSQLiteRuntime.ts`) used on installs pinned to WebView storage.
- [`device/`](device/) owns app-lifecycle connection refresh, keyboard,
  network, camera
  scanning, the password keychain (Credential Manager on Android, iCloud
  Keychain on iOS), and status-bar integration.
- [`diagnostics/`](diagnostics/) owns the native Sentry configuration and the
  source-map
  release pipeline tests.
- [`files/`](files/) owns cache staging, native sharing, native cache/storage
  wipe (`clearNativeAppCache.ts`), and native file viewing.
- [`native/`](native/) owns the `TearleadsEngine` native storage and engine
  bridge (`tearleadsEnginePlugin.ts`, `capacitorNativeSqliteRuntime.ts`,
  `capacitorNativeEngineClient.ts`, `capacitorNativeBlobStore.ts`), host config
  wiring (`capacitorStorageHostOptions.ts`), and fail-closed backend pinning
  and boot recovery (`storageBootRecoveryState.ts`, `capacitorStorageBoot.tsx`).

Tests stay beside the adapter or native contract they cover; shared test kits,
fixtures, and release-script tests live under [`../tests/`](../tests/). Reusable
behavior
belongs in `app` or `@tearleads/client-sdk`; this package only composes those
facades with Capacitor plugins and must not become a reusable dependency.

[`scripts/buildWorker.ts`](../scripts/buildWorker.ts) copies the SDK's prebuilt
SQLite worker and WASM
(`@tearleads/client-sdk/sqlite/*`) and the PDF.js worker assets into
`public/`.
