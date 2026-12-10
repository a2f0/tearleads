# @tearleads/client-sdk

The React-free Tearleads client runtime: local SQLite persistence, keys, sync,
encrypted blobs, and the domain workflows hosts build on. Hosts adapt platform
behavior into the SDK rather than duplicate its setup.

## Entry points

| Entry point | Use for |
| --- | --- |
| `@tearleads/client-sdk` | `Tearleads`, SDK service types, local keyring helpers, document contracts, sync diagnostics, stores, purchase capabilities, and public workflow symbols |
| `@tearleads/client-sdk/sqlite` | Default SQLite worker runtime factory (`createSQLiteRuntime`), opt-in co-located browser Rust engine coordinator (`createBrowserRustEngineCoordinator`), `openOpfsSahPoolBlobStore`, executor contracts, the lost-connection error (`DatabaseConnectionLostError`, `isDatabaseConnectionLostError`, also raised when the worker revokes an idle transaction), `isDatabaseTransactionBusyError` for a statement refused behind another tab's transaction, `classifyDatabaseFailure` (`DatabaseFailureKind`) and `retryWhileDatabaseBusy` (`DATABASE_BUSY_RUN_LIMIT` runs) to keep such refusals out of retry budgets, and adapter helpers |
| `@tearleads/client-sdk/sqlite/worker.js` | The default SQLite worker module to serve |
| `@tearleads/client-sdk/sqlite/engine-worker.js` | The opt-in co-located browser Rust engine Dedicated Worker module to serve |
| `@tearleads/client-sdk/sqlite/sqlite3.wasm` | The SQLite WebAssembly to serve beside `worker.js` and `engine-worker.js` |
| `@tearleads/client-sdk/sqlite/tearleads_engine_wasm.wasm` | The Rust engine WebAssembly to serve beside `engine-worker.js` |
| `@tearleads/client-sdk/sqlite/sqlite3-licenses.md` | The licenses that ship with the SQLite files |
| `@tearleads/client-sdk/testing` | Trusted-identity fixtures for integration tests; never production code |

## Quick start

```ts
import { Tearleads } from "@tearleads/client-sdk";

const tearleads = new Tearleads();
```

The minimal instance uses same-origin API routes, memory blob storage, default
logging, and an idle database. Initialize SQLite, then configure the SDK before
using persistence, sync, or identity generation. Here `localKeys` comes from the
host's [local keyring](https://github.com/a2f0/tearleads/blob/main/docs/developer/client-sdk/local-keyring.md#local-keyring):

```ts
import { createSQLiteRuntime } from "@tearleads/client-sdk/sqlite";

const sqliteRuntime = createSQLiteRuntime();
await sqliteRuntime.client.init({
  dbName: "/app-identity.db",
  cipher: "chacha20",
  key: localKeys.sqliteKey,
  persistence: "opfs-sahpool",
});
tearleads.database.configure({
  client: sqliteRuntime.client,
  id: sqliteRuntime.id,
});
```

`createSQLiteRuntime` runs SQLite in a module worker that it starts from
`/worker.js`, or from the URL you pass as `workerUrl`. Serve the package's
SQLite files from your app's origin, side by side: the worker loads
`sqlite3.wasm` from beside itself, with the `application/wasm` content type.
Ship `sqlite3-licenses.md` with them. For example, in a build script:

```ts
import { copyFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

for (const file of [
  "worker.js",
  "engine-worker.js",
  "sqlite3.wasm",
  "tearleads_engine_wasm.wasm",
  "sqlite3-licenses.md",
]) {
  const source = import.meta.resolve(`@tearleads/client-sdk/sqlite/${file}`);
  await copyFile(fileURLToPath(source), `public/${file}`);
}
```

Hosts using `createBrowserRustEngineCoordinator` serve `engine-worker.js`,
`tearleads_engine_wasm.wasm`, and `sqlite3.wasm` side by side (see
[SQLite setup](https://github.com/a2f0/tearleads/blob/main/docs/developer/client-sdk/sqlite-setup.md#co-located-browser-rust-engine-worker)).

SQLite defaults to `persistence: "memory"`, which loses the database on worker
restart or page reload. The example opts into `"opfs-sahpool"` to persist it in
the origin private file system (OPFS); serve the page from a secure context.
If OPFS is unavailable, initialization fails instead of falling back to memory.

Typecheck with `skipLibCheck: true`: the declarations of drizzle-orm and
loro-crdt, which the SDK's types reference, do not typecheck without it.

When restoring a session with `tearleads.session.setContext`, restore its
`userId` together with its token. Automatic renewal replays an expired request
only when the original user is known and login authenticates that same user.
A login with a different or previously unknown user may install its new session,
but cannot authorize replay of the old request.

The [developer guide](https://github.com/a2f0/tearleads/blob/main/docs/developer/client-sdk.md)
covers constructor options, the host contract, the local keyring, and every
public entry point.
For document editing and creation, start with the
[document creation guide](https://github.com/a2f0/tearleads/blob/main/docs/developer/client-sdk/document-creation.md).

## Publishing

Inside the workspace the package exports `dist/`, built by
`bun run --filter='@tearleads/client-sdk' build`. The npm package is built
separately, into a directory you name, with its own generated manifest:

```sh
bun run --cwd packages/client-sdk package <out-dir>  # build the npm package
bun run --cwd packages/client-sdk package:smoke      # pack, install, run, typecheck, and bundle outside the workspace
```

The workspace packages the SDK imports (`@tearleads/crypto`,
`@tearleads/validators`, and the rest) export TypeScript source and are not
published, so the build compiles them with the SDK, from its entry points, and
ships each one under `internal/<package>/`. Imports of them become relative
paths. Only modules the entry points reach are emitted, and only declarations
their types reach are kept. The SQLite worker files come from the same
[`scripts/buildSqliteWorker.ts`][build-sqlite-worker] the workspace build runs,
which every Tearleads host copies, so npm consumers serve the worker the apps run.
The npm
dependencies are the packages that output imports, at the versions the
workspace pins, as caret ranges except for explicit compatibility holds. The
Loro hold keeps its exact declared version in the published manifest; see
[dependency maintenance](https://github.com/a2f0/tearleads/blob/main/docs/dependency-upgrades.md#current-constraints).
Source maps carry their sources inline and name them by file name alone.

[`scripts/publishedPackage.test.ts`][package-tests] builds the package and checks
its manifest, documentation links, that every module imports only its own files
or a declared dependency, and that no build path or test module ships. The smoke
script installs fresh consumers
with Bun and npm, imports every entry point under Bun and Node, resolves and
parses the SQLite worker files, and bundles the entry points for the browser.
It also runs the source-owned history identity regressions through the installed
compiled wrapper and checks split-commit replay under Node. These internal
paths are test diagnostics, not public SDK exports. It typechecks a consumer
under `bundler` and `nodenext` resolution with `skipLibCheck: true`, then again
without it, failing
on errors in the SDK's declarations and ignoring those in drizzle-orm's and
loro-crdt's own. It needs the network to install the consumer's dependencies.

Merging to `main` publishes. When [`packages/client-sdk`][sdk-source] changes
there, [`.github/workflows/client-sdk-publish.yml`][client-sdk-publish] publishes
the version in [`package.json`][workspace-manifest] if it is a stable `x.y.z`
newer than npm's `latest`, after the
smoke script passes. A merge that leaves the version alone, a re-run, or a run
that finishes after a newer release succeeds without publishing
(`agent-tool release plan` makes that call). Pull requests do not bump
versions, so bump the SDK's version by hand to release changes to it or to the
workspace packages above that it ships.

The workflow authenticates with
[npm trusted publishing](https://docs.npmjs.com/trusted-publishers) and
attaches provenance to each version. On npmjs.com the package's trusted
publisher names the `a2f0` owner, the `tearleads` repository, the
[`client-sdk-publish.yml`][client-sdk-publish] workflow, and the `npm` environment,
which the
repository restricts to `main`. Renaming the workflow or the environment breaks
publishing until that setting matches.

To publish by hand instead, run from the repository root with an account that
owns the `@tearleads` npm scope:

```sh
npm login --registry https://registry.npmjs.org
bun run publish:npm:dry-run client-sdk
bun run publish:npm client-sdk --otp 123456
```

[`scripts/release/publishNpmPackage.sh`][publish-npm-package] rebuilds into a fresh
temporary
directory, publishes its generated manifest with public access to
`https://registry.npmjs.org`, and removes the directory on success or failure.
A temporary `.npmrc` overrides any scope-specific registry without changing
your npm configuration. It accepts `--dry-run`, `--tag <tag>` (default
`latest`), and `--otp <code>`.

The generated manifest copies `version` from
[`package.json`][workspace-manifest], names this repository (npm requires that of
a version with provenance), and declares `"license": "UNLICENSED"`.

[build-sqlite-worker]: https://github.com/a2f0/tearleads/blob/main/packages/client-sdk/scripts/buildSqliteWorker.ts
[package-tests]: https://github.com/a2f0/tearleads/blob/main/packages/client-sdk/scripts/publishedPackage.test.ts
[sdk-source]: https://github.com/a2f0/tearleads/tree/main/packages/client-sdk
[client-sdk-publish]: https://github.com/a2f0/tearleads/blob/main/.github/workflows/client-sdk-publish.yml
[workspace-manifest]: https://github.com/a2f0/tearleads/blob/main/packages/client-sdk/package.json
[publish-npm-package]: https://github.com/a2f0/tearleads/blob/main/scripts/release/publishNpmPackage.sh
