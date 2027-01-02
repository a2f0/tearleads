# @tearleads/test-utils

Shared test utilities for the workspace's test suites. This package is test
support: production code must not import it.

- **Build guards** ([`builtArtifactGuards.ts`](src/builtArtifactGuards.ts)): a
  test suite calls them from its preload, and stops when a workspace `dist` or the
  native core library is older than its sources.
- **Engine file**: [`readEngineWasm`](src/engineWasmGuard.ts) reads the engine
  WebAssembly file for a test, and throws if it is missing or older than its
  sources. No preload checks that file, so read it only through this function.
- **Fake file system**: [`installFakeOpfs`](src/fakeOpfs.ts) gives a page an
  empty private file system (OPFS) in memory, for tests of what a blob store
  writes there.
- **Test user**: [`createTestUser`](src/createTestUser.ts) makes a user with
  fresh keys.
- **Trace recorders** ([`noBrickTrace.ts`](src/noBrickTrace.ts),
  [`restartProbeTrace.ts`](src/restartProbeTrace.ts),
  [`memberIdentityTrace.ts`](src/memberIdentityTrace.ts)): a scenario test
  records the steps that the real code took, and the projection checks in
  `scripts/protocol` compare them with the TLA+ model of the same name. All of
  them use [`traceRecording.ts`](src/traceRecording.ts).
