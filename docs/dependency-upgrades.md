# Dependency maintenance

Workspace versions live in [`package.json`](../package.json), package manifests,
and [`bun.lock`](../bun.lock). Toolchain versions live in
[`.mise.toml`](../.mise.toml); Terraform provider constraints and lockfiles live
beside each stack. Native dependency lockfiles and SQLite build checksums are
checked in with their owning packages.

Linux and macOS CI install each job's required tools from
[`.mise.toml`](../.mise.toml) and [`mise.lock`](../mise.lock) through the pinned
mise action. Every workflow pins the same mise `version`, which must read the
lockfile's `lockfile_version` (format 4 needs mise 2026.11.1 or later), so bump
those pins before running `mise lock --upgrade`. Keep Bun's `packageManager`
declaration aligned with its mise pin.
Ruby keeps `ruby/setup-ruby` for Bundler caching, and npm trusted publishing
keeps `actions/setup-node`. Windows jobs keep `oven-sh/setup-bun` and `rustup`;
their Bun and Rust pins, along with the Rust builder stage in
[`packages/app-electrobun/scripts/linuxRelease.Dockerfile`](../packages/app-electrobun/scripts/linuxRelease.Dockerfile),
must match [`.mise.toml`](../.mise.toml), since [`mise.lock`](../mise.lock)
covers macOS arm64 and Linux x64, not Windows or Docker images.

Regenerate TLA+ integrity with `mise lock`, targeting every recorded platform,
not only the host. For the Linux entries, use:

```sh
mise lock --platform linux-x64,linux-x64-baseline,linux-x64-musl,linux-x64-musl-baseline github:tlaplus/tlaplus
```

Verify the downloaded JAR against the digest in
[`scripts/checks/tlaToolsPin.sh`](../scripts/checks/tlaToolsPin.sh), preserve
unrelated lock entries, and require the matching CI platform's locked install.
A passing macOS model check does not prove Linux's lock is complete.

Astro's CLI uses Node even when Bun starts the website tests. Keep a supported
Node on `PATH` for local website builds; Astro 7.5.3 requires at least 22.23.4.
The CI build lane selects Node 24.22.2 LTS explicitly and includes its version
in `CI_TOOLCHAIN`, so a runner's ambient Node cannot determine or cache those
build results. The nightly `Uncached tests` workflow reuses that lane.

[Shared agent workflows](../AGENTS.md#agent-tooling-and-shipping) use an exact
npm version of `@a2f0/agent-tool`. After changing it, run `bun run agents:sync`
and commit the lockfile, the managed skill and
[permission manifests](developer/static-analysis.md#harness-permissions), the
skills, and the generated [`.claude/settings.json`](../.claude/settings.json)
and [`.codex/rules/agent-tool.rules`](../.codex/rules/agent-tool.rules)
together. Check
[hook installation](developer/static-analysis.md#ci-and-the-push-gate) and the
branch, commit, CI-gate, and release-policy fixtures; the repository's own Turbo
verification and Java/TLA toolchain checks stay in place. Run
`bun run test:static-analysis` and `bun run test:npm-publish` before the normal
[full gate](developer/verification.md#before-a-push).

## Current constraints

Revisit these constraints when updating their owning package or runtime, and
remove them when the stated checks pass without the pin.

- `openapi-typescript` 7.13.0 needs the TypeScript 6 compiler API
  ([openapi-ts/openapi-typescript#2841](https://github.com/openapi-ts/openapi-typescript/issues/2841)),
  so [`packages/openapi-types`](../packages/openapi-types/README.md) holds
  `@typescript/typescript6` for it and nothing else. `hoistPattern` in
  [`bunfig.toml`](../bunfig.toml) exists only because of that version 6: it keeps
  it away from tools that import `typescript` without declaring it, which got
  either version at random. When a release supports TypeScript 7 and
  `bun run lint:openapi` passes with it, move the generator to
  [`packages/validators`](../packages/validators/README.md) and remove both the
  workspace and `hoistPattern`. Keep the dependency-cruiser case in
  [`typescriptVersions.test.ts`](../scripts/checks/staticAnalysis/typescriptVersions.test.ts):
  `@bufbuild/protoplugin` still installs 5.4.5, which must not be hoisted either.
- `@sentry/cli` stays on 3.x. Version 4 is a rewrite in JavaScript, and the
  [desktop upload](../packages/app-electrobun/scripts/sentryCliUpload.ts) gives
  its token only to the pinned native binary, whose environment and
  configuration handling it has checked. Repeat those isolation checks before
  moving.
- PGlite stays on 0.5.x, which runs PostgreSQL 18 like the `postgres` image in
  [CI](../.github/workflows/ci.yml). Version 0.6 runs PostgreSQL 19; move both
  together, after checking what the deployed PlanetScale databases run.
- dependency-cruiser runs in Node because `typescript/sync` does not start in
  Bun ([oven-sh/bun#39747](https://github.com/oven-sh/bun/issues/39747)). Go back
  to calling it from Bun, and drop Node from CI's `Lint` job, when
  [`dependencyCruise.test.ts`](../scripts/architecture/dependencyCruise.test.ts)
  passes that way. Do not use its `swc` parser instead: it misses type-only
  edges that the rules check.
- MSW stays on 2.15.0: 3.0.13 bypasses request handlers under pinned Bun 1.5.0.
  Revisit when MSW/Bun changes, proving interception and strict unhandled-request
  rejection under the pinned Bun runtime, not only Node.
- Loro is pinned to the exact version 1.19.1. History identity, the void
  verdicts a reader records under its
  [decoder identity](../packages/loro/src/importMetadata.ts), and the import
  refusals the sync judge names all follow the runtime's exact behavior, so a
  range would let two installs of one SDK release disagree about the same
  update. 1.17.1 failed the history identity regression (snapshot reimport and
  segmented update replay exported different operation grouping); 1.19.1
  passes it. Move the pin only after reading the Loro changelog for changes to
  what `import`, `export`, and local writes refuse, and only when the
  [history identity regression](../packages/loro/src/historyIdentity.test.ts),
  the [insert grouping tests](../packages/loro/src/historyGrouping.test.ts),
  the history unit tests
  ([unit model](../packages/loro/src/historyUnitModel.test.ts),
  [runs](../packages/loro/src/historyRuns.test.ts),
  [change splits](../packages/loro/src/historyChangeSplits.test.ts),
  [holders](../packages/loro/src/historyHolders.test.ts),
  [soundness](../packages/loro/src/historySoundness.test.ts),
  [overlapping ranges](../packages/loro/src/historyOverlap.test.ts)),
  the [runtime contract](../packages/loro/src/runtimeContract.test.ts), the
  [import refusals](../packages/loro/src/importRefusal.test.ts), the
  [history segments](../packages/loro/src/historySegments.test.ts), the
  [text write budgets](../packages/loro/src/textUpdate.test.ts), and the
  complete SDK rotation, recovery, provenance, and settlement suites pass, with
  the API suite (`bun run check:package @tearleads/api`), whose Worker loads
  the same catalog version's `loro-crdt/web` build. A new version changes the
  decoder identity, so every device judges its void updates again once. The
  move from 1.16.4 assumed a [greenfield reset](./developer/operations/greenfield-reset.md):
  1.16.4 kept the first of two contents stored at one operation id, and 1.19.1
  refuses to open a store that already holds such a pair.
  Skip 1.21.0 to 1.21.2, where forking or snapshotting at an earlier version is
  broken. 1.21 also refuses more malformed input on import, such as tree move
  cycles, unknown container types, and wrong change lengths, so the import
  refusals need cases for those before the pin moves. Take 1.21.3 or later in
  one step rather than stopping at 1.20, because each version changes the
  decoder identity. Move the Rust `loro` crate in the same change. A plain
  `cargo update` moves it and the `loro-*` crates it is built from, so name the
  crates to update and check that those still read 1.20.0 in `Cargo.lock`.
  The [SDK publish manifest](../packages/client-sdk/scripts/publishManifest.ts)
  publishes the exact version resolved from the declaring catalog; unrelated
  externals retain caret ranges. The
  [package smoke](../packages/client-sdk/scripts/smokePackage.ts) runs the
  history regression through the installed wrapper under fresh Bun and npm
  installs of the packed SDK, including split-commit replay under Node, before
  automatic publishing. After publication, repeat the consumer checks against
  the actual registry archive: a local candidate is not proof of the released
  package. Preserve operation-history verification; text or vector equality
  cannot replace it.
- Electrobun consumes its generated Hutch SDK and TypeScript configuration.
  `prepare:devkit` prepares ignored SDK output before standalone checks.
  Keep the paired toolchain and Windows host-transport fix; validate macOS,
  Linux, and Windows when changing the pair, including the
  [Windows port-conflict regression](../packages/app-electrobun/README.md#native-persistence-checks).
  CI validates only Windows, so moving past Electrobun 2.0.4 needs the macOS
  and Linux checks by hand. 2.0.8 adds a usage reporter that starts only when
  the app config has an `insights` section; leave that section out.
- RevenueCat native SDK pins follow the Capacitor purchase bridge's dependency
  chain, including the direct Xcode package pin. Align those pins before
  rebuilding both native platforms; do not update transitive SDKs independently.
  Keep bridge 13.7.4 until the [v14 asynchronous-call and store-error
  migration](https://github.com/RevenueCat/purchases-capacitor/blob/14.0.0/migrations/v14-MIGRATION.md)
  is validated through native startup, purchase, and restore on both platforms.
  Compile and bridge-unit tests alone do not establish live store behavior.
- Android uses AGP 9's built-in Kotlin support, compile and target SDK 37,
  and AndroidX Core 1.19.1. Biometric 8.9.1 supports the hidden
  `FingerprintManager` API through reflection.
  Debug builds declare and request Android 17's
  [local network permission](https://developer.android.com/privacy-and-security/local-network-permission)
  and allow cleartext only to the emulator host `10.0.2.2`, so they can reach
  the development API; release builds declare neither. Raise the target only
  with a reviewed behavior migration for that Android release, like the
  [Android 17 changes](https://developer.android.com/about/versions/17/behavior-changes-17),
  and the Maestro offline flows passing on an emulator at that API level.
- Java 25 LTS remains the supported Android runtime with Gradle 9.9.4; Gradle
  [runs on Java 25](https://docs.gradle.org/current/userguide/compatibility.html)
  from 9.1.0. Keep the `.mise.toml` Gradle pin equal to the checksum-pinned
  wrapper, because the Android scripts regenerate the untracked wrapper JAR
  from it. Change the pair only after the Android build is verified.
- Lean stays at 4.35.0, because newer releases add `Classical.choice` to the
  axioms that `#guard_msgs` pins in the [Lean model](../formal/lean/README.md).
  4.37.1 adds it to 32 theorems, including four of the Gate F4 theorems that
  must stay constructive. 4.36.0 adds it to 18 sync theorems and to none of
  Gate F4. Rework the affected proofs rather than widen the pinned output, or
  use a release whose library lemmas no longer need the axiom.
- Cloudflare stays on 5.24.x in the `storage` stacks and on 5.27.x in
  `postgres`, and PlanetScale on 1.9.x. Newer versions make `soft-reset prod`
  refuse until the owner applies both production stacks, so move them together
  with those applies.
- LocalStack 4.14.0 supports the local workflow without account credentials.
  Preserve that workflow when considering a newer release.
- CI uses PostgreSQL 18.7; staging and production each use an independent
  PlanetScale PostgreSQL stack. Validate each affected deployment's supported
  database version when changing this matrix.
- Capacitor 9 builds iOS only with Xcode 27, so CI compiles the app on GitHub's
  `xcode-27` runner. Xcode compiles Capacitor and its plugins from
  `node_modules`; run `cap sync` after every dependency install.
- Capacitor writes the iOS 18 floor as `.iOS(.v18)`, which needs Swift tools
  version 6.0. [`capacitor.config.ts`](../packages/app-capacitor/capacitor.config.ts)
  sets it; keep that setting until Capacitor's default is 6.0 or later.
- Keep the Knip production-entry regression when updating Knip; the upstream
  implementation now passes it. Security overrides are maintained with the
  [current advisory exceptions](developer/audits/dependency-audit.md).

## Behavior to preserve

Run the relevant regressions and validate the affected integrations when
upgrading these dependencies:

- Zod/OpenAPI changes preserve registered wire contracts and tested runtime
  refinements. Crypto changes preserve
  [recovery-key](security-guarantees/overview.md#recovery-key-disclosure) BIP39
  phrases and complete identity key hashes in the deterministic test vectors.
- Sentry uses explicit `dataCollection` exclusions and server-only exports;
  preserve diagnostics allowlists and the
  [privacy regressions](../packages/diagnostics/src/core/collectionPolicy.test.ts).
- Loro cursor attribution uses each code point's first UTF-16 unit; retain
  the [astral-character and snapshot checks](../packages/loro/src/loro.test.ts)
  of operation identity.
- Stripe's client and server version contracts and live-test limits remain in
  the [payment compatibility notes](developer/audits/dependency-audit.md#stripe-client-and-server-compatibility).

## Update workflow

Check upstream release instructions before changing a major version. Update
related package families together, regenerate the owning lockfiles, and run the
checks and builds that consume the changed dependencies. Run both Knip modes
when production dependencies change, and follow the
[dependency audit policy](developer/audits/dependency-audit.md) for advisories.

Always run a complete preview before
[infrastructure apply or deployment](developer/infrastructure.md#infrastructure-lifecycle);
skip upgrades that destroy, replace, recreate, or cannot establish safety. The
current state must own the live resources, and previews must use authenticated
target accounts. If ownership or credentials are unavailable, hold the affected
Terraform and Wrangler upgrades and record the reason in the PR. Bundle builds
and mocked Terraform tests validate code only.

Terraform provider updates require reviewed plans and lockfiles for Linux amd64
and macOS arm64. A provider that reads back new fields makes the [soft
reset](developer/operations/soft-reset-drift.md) refuse until the owner applies
the stack, even when the plan shows no changes.

SQLite archive updates require a verified checksum and a rebuilt wasm
artifact. Preserve encrypted databases across SQLite runtime
updates:
[`packages/sqlite-worker/tests/cipherUpgrade.test.ts`](../packages/sqlite-worker/tests/cipherUpgrade.test.ts)
opens historical encrypted bytes through the production loader, checks the
wrong-key boundary, and verifies reads and writes after reopening, as
[`wasm_compat_tests.rs`](../packages/core/crates/tearleads-sqlite/src/wasm_compat_tests.rs)
does for the native engine. Keep every fixture when upgrading, and first add one
written by the version being replaced, as the
[fixture notes](../packages/sqlite-worker/tests/fixtures/README.md) describe. The
pinned SQLite3MultipleCiphers 2.8.0 [ChaCha20
parameter
table](https://github.com/utelle/SQLite3MultipleCiphers/blob/v2.8.0/src/cipher_chacha20.c#L14-L48)
keeps legacy mode 0 and 64007 key-derivation iterations; check those defaults
and persisted-file compatibility before changing the [cipher](cipher-suites.md)
or its version. The memory OPFS shim exercises the real codec; browser OPFS
checks remain necessary for changes to the browser storage integration. Native
updates require their platform builds in addition to the workspace checks.
Deployments use the reviewed source and lockfiles; dependency updates do not
implicitly reset application databases.

Keep this document and the linked audit notes current: reconcile constraints
against the final dependency graph, update rationale and removal checks in
place, and remove resolved entries. Keep per-run inventories, old/new version
tables, audit results, validation and preview receipts, and skipped-work ledgers
in the upgrade PR. Use an existing sweep issue only when requested; do not
create one just to store evidence. [`README.md`](../README.md) and
[`AGENTS.md`](../AGENTS.md) need only concise links. Keep credentials, raw logs,
state, and plans out of public records.
