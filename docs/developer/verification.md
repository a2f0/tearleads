# Verification

For agent sessions, wrap verification and other noisy commands with the shared
output harness:

```sh
bun run agent:run --label checks -- bun run check:affected
bun run agent:run --label package -- bun run check:package @tearleads/api
bun run agent:run --label push -- bun run agent-tool branch push <reviewed-sha> --remote origin
bun run agent:logs <reported-log-path> --tail-lines 40 --max-bytes 4096
```

The harness, from the pinned `@a2f0/agent-tool`, keeps full stdout and stderr
in private local files, prints a compact receipt on success, and includes a
bounded excerpt on failure. Its exit status is the command's exit status. The
log reader returns bounded, sanitized excerpts; inspect those before requesting
more output. The harness receipt does not replace the verification reports
described below, which also prove Turbo task and artifact completeness.

`bun run check` and `bun run check:affected` use the same verification runner.
Each runs `build:packages` (SQLite, the client SDK, the app bundled icon
catalog, and the Electrobun devkit), TypeScript, `check:fast`, and then the full
or affected Turbo tests. Builds finish before tests begin.

Rebuild the [client SDK](client-sdk.md) before its own tests:
[`scripts/distArtifacts.test.ts`](../../packages/client-sdk/scripts/distArtifacts.test.ts)
inspects `dist`, and a few tests import `@tearleads/client-sdk`.
`turbo run test` builds the SDK first; a bare `bun run test` in the package does
not, because a test script that rebuilt `dist` would delete it under other
packages' tests running alongside it in Turbo.

The Turbo test and E2E scripts first record the planned tasks, then require a
fresh run summary proving every planned task succeeded, by execution or from
cache. Turbo can exit zero after interruption, so an exit code alone is
insufficient. Missing, incomplete or stale evidence fails verification.
Run summaries accumulate under `.turbo/runs` for inspection; remove that ignored
directory when the evidence is no longer needed.

For focused tests, select the exact workspace name from its `package.json`:

```sh
bun run check:package @tearleads/api
bun run check:package app --test-name-pattern 'folder recovery'
bun run check:package @tearleads/client-sdk
```

For `@tearleads/api` and `@tearleads/client-sdk`, this command runs
`build:runtime` (SQLite, the SDK, and the app bundled icon catalog), then the
selected workspace's `test` script. Other selections run `build:packages`, which
also prepares the Electrobun devkit. The focused API and SDK suites need no
desktop toolchain.
Additional arguments go to that script as separate arguments, including patterns
with spaces. The API script tests on in-memory PGlite (see
[database backends](api/api-persistence.md#database)).
Package mode does not run TypeScript, static checks, or browser E2E tests; use
`check:affected` or `check` for a handoff. Dependencies must already be
installed; the runner does not install tools or change the lockfile.

[CI](ci-merge-gate.md) runs the same API and SDK tests through
`runVerifiedTurbo.ts test` with a workspace filter; Turbo builds their
dependencies first. Prefer `check:package` locally for its source-fingerprinted
report and forwarded test arguments. To narrow API tests, use
`--test-name-pattern`; its script always selects `src` and in-memory PGlite,
regardless of an outer `API_DATABASE` value.

Each run prints the path to a JSON report under the checkout's Git directory:
`git rev-parse --git-path verification` locates the report directory, including
in linked worktrees. Reports record the mode, package, starting and ending Git
commit/tree IDs, working-tree status and content fingerprints, commands, step
durations, exit codes, and skipped steps after a failure. Dirty worktrees are
supported and identified in the report. A changed revision or source fingerprint
fails the run, even when all commands succeeded.

Reports are saved before and after each step. An abruptly killed process leaves
a `running` report rather than a successful result. Each run has its own file,
and reports are local evidence, not a replacement for CI. Avoid editing
source or running concurrent builds/tests while a verification run is active:
the SDK build replaces output that dependent tests consume.

## Turbo task inputs

CI shares Turbo's cache through the GitHub Actions cache, and a hit replays a
pass without running the task. A hash covers the package's files, its
`dependsOn` tasks, the lockfile, `globalDependencies`, and `CI_TOOLCHAIN`. A
task reading anything else must say so in its package `turbo.json`: a
`$TURBO_ROOT$` input for a repository file, or `<package>#sources` in
`dependsOn` for another workspace's source. Depend on
`<package>#runtime-sources` instead when the task runs that package's code but
never its test files: it hashes everything except `*.test.ts(x)` (and
`@tearleads/core` also excludes non-product crates, non-build scripts, and
`README.md`), so a test-only or non-product change keeps the dependent's cache.
`build` leaves tests out of its hash for the same reason. The nightly `Uncached
tests` workflow catches a missed input.

The SDK's native SQLite regression also runs Node/V8. CI installs the exact
test/build version from [`.nvmrc`](../../.nvmrc) before the SDK tests and keys
`CI_TOOLCHAIN` on the actual Bun and Node versions, OS, and architecture. The
nightly workflow calls that same CI workflow with cache reads disabled. The
Node pin is a global Turbo input; the SDK test task also hashes its CI and
nightly workflow wiring. CI's `Lint` job installs the same Node for the
[dependency graph](#typescript-compiler).

## Multi-party scenarios

[`packages/bob-and-alice`](../../packages/bob-and-alice/) checks
[keying](../keying-design.md) behavior end to end. Each device is a full
[`Tearleads`](../../packages/client-sdk/src/Tearleads.ts) client with its own
SQLite database on the
[native engine host](../../packages/bob-and-alice/README.md#engine-host),
talking over HTTP to the API served in-process from
`@tearleads/api/test-runtime`. A reference model of
[grants](../glossary/access.md#grant), parent pointers, group memberships, and
[document links](../sync/document-link-and-sync-protocol.md) decides who should
read and write each [document](../glossary/content.md#document), and every
scenario compares each device's reads with it.

Add a scenario when a change can alter who reads or writes a document:
sharing, group membership, revocation, moves, links,
[key rotation](../glossary/keys.md#rotate), or reading from a fresh install. Run
them with `bun run check:package @tearleads/bob-and-alice`. The package's Turbo
test task depends on `@tearleads/api#runtime-sources`, so an API source change
misses its cache and an API test-only change does not. It and chaos-monkey's
also hash the native library and engine WASM module they load from
`packages/core/pkg`.
Pin a reproducible open bug in a scenario file as `test.failing`; convert it
to an ordinary regression after its fix. See the
[package README](../../packages/bob-and-alice/README.md).

[`packages/chaos-monkey`](../../packages/chaos-monkey/) reuses that harness to
restore or tamper with the API's database and check what every device does
next: refuse with a security incident, or converge once the API is honest
again. It pins each way the fleet falls short by asserting today's behavior,
so a fix fails the pin. Run it with
`bun run check:package @tearleads/chaos-monkey`; see its
[README](../../packages/chaos-monkey/README.md).

## App engine tests

The app suite runs the Rust engine through `@tearleads/core`'s native library
(`packages/core/pkg/native`), which `@tearleads/core#build` compiles. Its
[preload](../../packages/app/happydom.ts) stops the run when the library is
missing or older than its Rust/Protobuf/ABI sources, and no helper falls back
to the WASM engine, which core's
[conformance suite](../../packages/core/src/protoConformance.test.ts) and the
web E2E suite hold to the same behavior. The few tests that open the WASM engine
themselves fail if its file is older than those sources, and `build:native` does
not renew it. Rust test files do not count as sources.

- [`createInMemoryEngineClientFactory`](../../packages/app/test/helpers/inMemoryEngineClientFactory.ts)
  gives each database name the engine's in-memory database, which is gone when
  its client closes. A test that closes a database's engine and opens that
  database again (a restart, a lock, an identity switch) asks for a
  `reopenable` factory, as `reopenableEngineVaults: true` or a
  `localIdentityNamespace` (unless overridden with `reopenableEngineVaults: false`)
  does on a test host config. Each database is then an
  encrypted file in a temporary directory of the test process, removed after
  each test. Opening a closed in-memory database again fails the test instead
  of starting empty.
- [`createPersistedPaneStorage`](../../packages/app/test/helpers/persistedPaneStorage.ts)
  is the reopenable store of a pane restart test, and
  [`openEngineClientForTest`](../../packages/app/test/helpers/engineIntegrationHarness.ts)
  opens one in-memory engine without a host config.
- The native library allows one connection to a database in a process, has no
  SQL command, and reads the system clock. A test that runs SQL beside a live
  engine, or moves the engine's clock, opts into the WASM engine through
  [`wasmTestEngine.ts`](../../packages/app/test/helpers/wasmTestEngine.ts) or
  [`wasmPersistedPaneStorage.ts`](../../packages/app/test/helpers/wasmPersistedPaneStorage.ts).

## Prerequisites

Use a Git checkout with a known base (`origin/main` by default), not a source
archive without `.git`. Verification uses Git to locate the repository, compare
OpenAPI changes, and record source fingerprints. Fetch `origin/main` before
base-sensitive checks, or set `OPENAPI_BASE_REF` to the intended comparison ref.

Review [`.mise.toml`](../../.mise.toml), then run `mise trust` in this checkout
before `mise install`. Trust is path-specific: a fresh clone can require a
separate review. Do not disable trust globally to work around a shell startup
error.

| Command | Prerequisites beyond the checkout |
| --- | --- |
| `check:package @tearleads/api` | Pinned Bun, `bun install --frozen-lockfile`, and the SQLite download tools below. No Electrobun devkit, protocol-model, OpenAPI-compatibility, or Ruby lint gate runs in this focused check. |
| `check:package @tearleads/client-sdk` | The focused API prerequisites plus Node 24.22.2 from [`.nvmrc`](../../.nvmrc) on `PATH`, for the real V8/native SQLite regression. No desktop or static-gate toolchain is required. |
| `check:fast` | Installed dependencies, Node 24.22.2 or newer on `PATH`, and pinned mise tools, including Java/TLA+, oasdiff, ShellCheck and Ruby; run `bundle install` in [`packages/app-capacitor`](../../packages/app-capacitor/) for Ruby lint dependencies. Prepares the Electrobun devkit and SDK declarations. |
| `check` or `check:affected` | The static-gate prerequisites plus package builds, TypeScript, and the selected test suites; browser E2E also requires the Playwright browsers. |
| `lint:architecture`, `test:architecture`, or `report:dependencies` | Installed dependencies and Node 24.22.2 or newer on `PATH`, to [parse the dependency graph](#typescript-compiler). |
| The push gate | Installed dependencies, a prepared Electrobun devkit for Knip, and the pinned oasdiff, ShellCheck, and Ruby (with `bundle install` in [`packages/app-capacitor`](../../packages/app-capacitor/)). It builds nothing and runs no tests. |

`build:runtime` builds `@tearleads/core` — both its WASM bundles and native
library (`buildNative.sh`; skipped when `TEARLEADS_CORE_USE_PREBUILT_WASM=1` is
set with prebuilt WASM on disk, as CI's `use-core-wasm` action does in WASM-only
lanes) — downloads the pinned SQLite WASM archive when uncached, and builds the
SDK. Building `@tearleads/core` locally
from Rust requires the pinned Rust toolchain plus both WebAssembly targets
(`rustup target add wasm32-unknown-unknown wasm32-wasip1`) and `binaryen`
(`wasm-opt`); see [Rust core architecture](rust-architecture.md) and
[`packages/core/README.md`](../../packages/core/README.md). Have `curl`,
`unzip`, a SHA-256 utility, and network access for uncached downloads.
`build:packages` also prepares the Electrobun devkit; see the
[desktop setup guide](../../packages/app-electrobun/README.md) for supported
platforms and devkit cache/offline behavior. Run `bun run test:rust-live-api`
to build `tearleads-native`, `@tearleads/sqlite-instance`, and
`@tearleads/client-sdk` fresh, boot a live in-process `@tearleads/api` Hono +
PGlite + WebSocket server, and exercise the `tearleads-native` black-box C ABI
conformance (`conformance_live_api`), `tearleads-host` (`live_api_parity`),
`tearleads-cli`, and TypeScript Protobuf (`protoLiveApiConformance.test.ts`)
live-API suites end-to-end (pass `--ts-only` or `--skip-ts` to scope the TS
step).
The separate SDK `package:smoke`
command installs a consumer's dependencies from npm. The SDK test suite's
packaging tests build and inspect local output without that install; with
dependencies and SQLite artifacts cached, focused SDK tests need no npm access.
Other workspaces can add their own test prerequisites; check their README and
`test` script.

Select the Node version in [`.nvmrc`](../../.nvmrc) with your Node manager (or
an explicit installed binary directory) and verify `node --version` before
running SDK tests, including individual files, or the architecture checks,
which fail without it. This is a reproducible
test/build prerequisite, not a change to the published SDK's supported
consumer runtimes or its `engines` contract. The native regression must run;
an older ambient Node is not a reason to skip it. Node uses this separate pin
rather than changing the existing mise tool pins or generated lockfile.

For a checkout whose mise configuration cannot be trusted, the
[protocol](../../formal/README.md) and OpenAPI checks accept the explicit
[pinned-tool paths](#pinned-tools). This supplies tools without changing trust
state.

### Pinned tools

[`.mise.toml`](../../.mise.toml) pins every repository runtime and check tool
(with checksums in [`mise.lock`](../../mise.lock)):

- **Core runtimes & Rust/WASM:** `rust`, `bun`, `binaryen`, `buf`, `cargo-deny`
- **Verification & static analysis:** `java`, `github:tlaplus/tlaplus`,
  `github:leanprover/lean4`, `github:oasdiff/oasdiff`, `shellcheck`, `jq`
- **Mobile & infrastructure:** `ruby`, `gradle`, `cargo-ndk`, `terraform`, `tflint`

Node is pinned separately in [`.nvmrc`](../../.nvmrc). After cloning, install
the common check tools (or run `mise install` for the full set):

```sh
mise install java github:oasdiff/oasdiff github:tlaplus/tlaplus
```

When local mise configuration cannot be trusted, the check scripts accept
`OASDIFF_BIN`, `JAVA_BIN`, `TLA_TOOLS_ROOT`, and `LEAN_TOOLCHAIN_ROOT` as
explicit paths; point them at the versions pinned in
[`.mise.toml`](../../.mise.toml). For native Ruby gems on
macOS, also verify `command -v clang`: Lean's tool directory can shadow Xcode's
compiler. Select the compiler returned by `xcrun --find clang` and set `SDKROOT`
from `xcrun --sdk macosx --show-sdk-path` in the child environment. A scratch
compile does not replace `bundle install` and `bundle check` with isolated gem
paths and the existing frozen/deployment settings. Ruby's explicit source-build
setting matches the source archives recorded in [`mise.lock`](../../mise.lock);
do not silently substitute prebuilt Ruby artifacts. CI uses mise. The
protocol-model check validates the pinned Java version and the TLA+ jar digest
from [`scripts/checks/tlaToolsPin.sh`](../../scripts/checks/tlaToolsPin.sh) on
every run, either way. The OpenAPI check validates the reported oasdiff version
for `OASDIFF_BIN`; use only a trusted binary at that path. These direct checks
do not depend on Turbo's task cache.

Fetch `origin/main`, or set `OPENAPI_BASE_REF` to check OpenAPI against another
base commit.

### TypeScript compiler

TypeScript 7 provides the `tsc` command for every type check and package build,
and the parser for the tools that read source:

- The scripts in [`scripts/`](../../scripts/) use `typescript/async` through
  [`typescriptApi.ts`](../../scripts/lib/typescriptApi.ts). Open one compiler
  per script with `withTypeScript` and pass it on: each one is a process, and
  one left open keeps the script from exiting.
- dependency-cruiser uses `typescript/sync`, which does not run in Bun yet, so
  [`dependencyCruise.ts`](../../scripts/architecture/dependencyCruise.ts) runs
  it in Node. Without Node, or with one older than [`.nvmrc`](../../.nvmrc), the
  architecture checks fail.
- The OpenAPI type generator still needs version 6, which only
  [`packages/openapi-types`](../../packages/openapi-types/README.md) can import.

[Current constraints](../dependency-upgrades.md#current-constraints) says when
the last two can go. In published packages, export names separately instead of
with `export const { a, b } = value`: version 7 writes the whole destructured
object into the declaration.

## Fast local signatures

`TEARLEADS_TEST_FAST_SIGNATURES=1` swaps ML-DSA-87 for a test-only stand-in in
the client SDK, API, and app suites, which roughly halves the SDK suite; see
[test optimization](audits/test-optimization.md#techniques-that-work) for the
measurements. Set it on the command for local iteration:

```sh
TEARLEADS_TEST_FAST_SIGNATURES=1 bun run check:package @tearleads/client-sdk
```

- Each suite's preload imports
  [`fastSignatures.testFixtures.ts`](../../packages/crypto/src/signing/fastSignatures.testFixtures.ts)
  first; unset, it changes nothing. The API helpers that sign in a worker
  thread or a child Bun process import it themselves. ML-KEM stays real.
- [`packages/crypto`](../../packages/crypto/) has no preload, and
  [`packages/bob-and-alice`](../../packages/bob-and-alice/) and
  [`packages/chaos-monkey`](../../packages/chaos-monkey/) omit the signature
  stand-in from their preloads, so all three always sign for real. The crypto
  suite's
  [control test](../../packages/crypto/src/signing/fastMlDsa87.test.ts) proves
  neither primitive accepts the other's signatures.
- The SDK, API, and app Turbo `test` tasks declare the variable in `env`, so a
  pass cached with the stand-in is never replayed for a real-signature run.
- `bun run test:postgres-concurrency` unsets the variable: its workerd tests
  run the API inside workerd, which the stand-in cannot reach, so workerd's real
  verifier rejects stand-in signatures.
- A stand-in pass is for iteration. It does not replace the real-signature run
  before a push: anyone holding a public key can forge a stand-in signature.
  CI never sets the variable.

## Before a push

The [push gate](static-analysis.md#ci-and-the-push-gate) runs only quick static
checks, and CI is the authority on everything else: TypeScript, the package and
browser suites, the protocol models, and Terraform. After pushing, wait for CI
with `bun run agent-tool pr checks --wait`; when a job fails, read it with
`bun run agent-tool pr logs`, fix it, and push a reviewed commit to the same
branch. To keep that loop short, check what you changed before pushing:

- `bun tsc --build --pretty false` after any type or signature change, once
  `build:packages` (or `bun run generate:icons` after `--ignore-scripts`) has
  generated the SDK dist, app bundled icon catalog, and desktop devkit. It is
  **not** part of `check:fast` or the push gate, which type-check only
  [`scripts/`](../../scripts/) and root configs (`typecheck:tools`);
  `check:affected`, `check`, and CI's `Build and test` run it.
- `bun run check:package <workspace>` for the packages you changed, and
  `bun run check:affected` before handing off a larger change.
- `bun run lint:architecture` after adding or moving an `import`; the push gate
  leaves it to CI's `Lint` job. A cycle is easy to create by importing a shared
  symbol back from a module that already imports you; extract the symbol into
  its own module instead.
  dependency-cruiser's `no-circular` rule covers package source; Biome's
  `noImportCycles` (with type-only imports counted) covers every file it checks,
  including [`scripts/`](../../scripts/), so `bun run lint:biome` reports one
  there too.

`bun run check:fast` runs the checks and tool fixtures behind CI's `Lint` and
`lint-static` jobs, including the ones the push gate leaves out, in a few
minutes.

## Command reference

[`AGENTS.md`](../../AGENTS.md#preflight-commands) names the usual checks. Run
the smallest command that matches the handoff risk; `bun run check:fast`
includes the ones marked *fast*.

- `bun run check:fast`: formatting, OpenAPI generation and compatibility, API
  migration history, the database schema reference, docs diagram styles, bounded
  protocol models, package assertions, canonical ordering, Knip, architecture,
  file names, source shape, the duplication ratchet, binary-file, Python usage,
  ShellCheck, and Markdown checks.
- `bun run check:affected`: `check:fast`, TypeScript, and affected Turbo tests.
- `bun run check`: `check:fast`, TypeScript, and the full Turbo test suite.
- `bun run check:package <workspace-name> [test arguments...]`: one workspace's
  tests after the builds they need, as described [above](#verification).
- `bun run check:protocol-models` (*fast*): all bounded TLC checks registered in
  [`protocol-models.txt`](../../formal/tla/protocol-models.txt), using the Java
  and TLA+ tools pinned in [`.mise.toml`](../../.mise.toml). It and
  `bun run check:protocol-negative-controls` (*fast*) run two TLC processes at a
  time, longest recorded run first; set `PROTOCOL_TLC_PARALLELISM` to change
  that. CI splits the models across three runners with `PROTOCOL_MODEL_SHARD`.
- `bun run check:protocol-projection` (*fast*): the implementation-trace
  projection, which needs the same Java and TLA+ tools.
- `bun run check:member-identity-projection` (*fast*): the
  `MemberIdentityCommitment` and `MemberIdentityChain` implementation-trace
  projections, which need the same Java and TLA+ tools plus the built
  `@tearleads/core` engine WASM bundle (`bun run --cwd packages/core build:engine-wasm:app`).
- `bun run test:rust-live-api`: build `tearleads-native`, boot
  `@tearleads/api/test-runtime`, PGlite, and a real WebSocket
  `RealtimeGateway`, and run the `tearleads-native`, `tearleads-host`,
  `tearleads-cli`, and TypeScript Protobuf live-API conformance and parity suites
  against it.
- `bun run lint:biome:promises` (*fast*, in `lint:biome`): build the SDK's
  public declarations, then check production promises in the API, SDK, app,
  app-domain, crypto, and diagnostics packages. Its separate
  [`biome.promises.jsonc`](../../biome.promises.jsonc) keeps type scanning out
  of formatting hooks.
- `bun run test:biome:promises` (*fast*, in `lint:biome:promises`): build SDK
  declarations and prove the promise gate resolves SDK calls through gitignored
  build output.
- `bun run lint:knip:production` (*fast*): production-only dependency and source
  reachability.
- `bun run test:knip:production` (*fast*): production entrypoint regression
  fixtures against the pinned upstream Knip implementation.
- `bun run test:architecture` (*fast*): graph health and runtime dependency
  regression fixtures.
- `bun run test:static-analysis` (*fast*): Git snapshot, source-shape baseline,
  and ShellCheck inventory fixtures.
- `bun run lint:doc-links` (*fast*): Markdown links, fragments, and linked code
  references, with `-- --fix` and `-- --external`; see
  [documentation links](static-analysis.md#documentation-links) and the
  `validate-docs` skill.
- `bun run lint:canonical-ordering` (*fast*): sorting that feeds hashes; see
  [canonical ordering](static-analysis.md#canonical-ordering).
- `bun run lint:icon-buttons` (*fast*): app buttons that draw only an icon; see
  [icon-only buttons](../ui-design-system.md#icon-only-buttons).
- `bun run lint:scripts` (*fast*): ShellCheck over tracked shell files and shell
  shebangs; see [shell scripts](static-analysis.md#shell-scripts) for snapshot
  semantics and explicit script exceptions, and
  [dependency maintenance](../dependency-upgrades.md) for upgrade policy.
- `bun run report:dependencies:json`, `report:dependencies:mermaid`, and
  `report:dependencies:archi`: architecture diagnostics and graphs.

## Package versions

Pull requests do not bump workspace versions, so they no longer re-integrate
the base to take a new one. To release `@tearleads/client-sdk` or
`@tearleads/windowing`, bump that package's `version` by hand and refresh
`bun.lock` with `bun install`; its publish workflow publishes a version newer
than npm's `latest`. The SDK ships the workspace packages it imports, so bump
its version to release changes to them too. No check stops two release pull
requests from taking the same version, and the second would merge without
publishing, so just before merging confirm the bump is still newer than live
`main` and npm's `latest`. The private root [`package.json`](../../package.json)
keeps its `version` field as it is, and nothing reads it.

Web, Capacitor, and Electrobun capture every workspace's manifest version at
build time for System Monitor's **Environment** tab and copied support report.
Those versions change only when bumped by hand, so they do not identify a
client build; the Git commit in the same build information does.
[`packageVersions.ts`](../../scripts/lib/packageVersions.ts) reads the root
manifest only for its workspace list. Their build hashes include all workspace
manifests so cached bundles cannot report stale package versions.
