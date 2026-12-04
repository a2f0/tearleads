# DB Provider

- [`DatabaseProvider.tsx`](DatabaseProvider.tsx) owns the React-facing database
  lifecycle and exposes
  the active worker client through context.
- Host-facing SQLite runtime contracts and factories come from
  `@tearleads/client-sdk/sqlite`.
- Worker-thread plumbing lives in `@tearleads/sqlite-worker`, behind the SDK
  facade.
- Browser hosts can rely on the default module-worker runtime, which expects the
  host to serve a bundled worker at `/worker.js`.
- Non-browser or custom hosts should provide their own `createSQLiteRuntime`
  through [`AppHostConfig`](../../host/AppHostConfig.ts).
- Local backups use the SDK's streamed `.tbu` workflow (`exportLocalBackupBytes`,
  `restoreLocalBackupFromSource`, `backupFileRequiresPassword`), supporting
  password encryption or an unencrypted `.tbu` header flag.
  [`useLocalBackupOperations.ts`](useLocalBackupOperations.ts) binds the active
  identity's database and blob store to those SDK workflows.
