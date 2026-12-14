# DB Provider

- [`EngineProvider.tsx`](../engine/EngineProvider.tsx) owns the active Rust
  `EngineClient` lifecycle and mounts the Rust-engine-backed `DatabaseContext`
  bridge ([`rustEngineDatabaseBridge.ts`](rustEngineDatabaseBridge.ts)) plus
  the `TearleadsRuntimeInfraOverlay` directly inside `AppRuntimeProvider`.
- [`DatabaseProvider.tsx`](DatabaseProvider.tsx) exposes `useDatabase()` and
  `useVaultReady()`, acting as a pass-through inside `EngineProvider` and a
  fail-closed stub when mounted standalone outside `EngineProvider`.
- Host-facing engine worker and OPFS helpers live in `@tearleads/client-sdk`
  and `@tearleads/client-sdk/sqlite`.
- Browser hosts serve `/engine-worker.js` + `sqlite3.wasm` +
  `tearleads_engine_wasm.wasm`; native desktop (Electrobun) and mobile
  (Capacitor) hosts provide `createEngineClient` and `deleteEngineDatabase`
  through [`AppHostConfig`](../../host/AppHostConfig.ts).
- Local backups stream `.tbu` archives directly through the active
  `EngineClient` ([`engineBackupStreaming.ts`](engineBackupStreaming.ts) and
  [`useLocalBackupOperations.ts`](useLocalBackupOperations.ts)), supporting
  password encryption or an unencrypted `.tbu` header flag.
