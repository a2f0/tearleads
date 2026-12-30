# CI and merge requirements

The `protect-main` GitHub ruleset must require `CI gate`, `Lint`,
`Build and test`, `Postgres concurrency`, and
`windows / Windows CEF persistence` from the GitHub Actions app, with no
bypass actors. It does not require a branch to be up to date before merging.
The ruleset is repository configuration; editing a workflow alone does not
make a check required.

`CI gate` runs on every pull request and main-branch push. On every PR it
requires the `@tearleads/core` artifact build (`Build core (wasm-app)`,
`Build core (engine-dev)`, and `Build core (native)`, which build three
disjoint `pkg/` slices in parallel and fan out through
[`.github/actions/use-core-wasm`](../../.github/actions/use-core-wasm/) with
`TEARLEADS_CORE_USE_PREBUILT_WASM=1`), lint, the protocol models, workspace
builds, TypeScript, package tests, the web build, the web E2E suite, Postgres
concurrency, and Windows CEF persistence to pass (when `core` changes,
[`windows-native.yml`](../../.github/workflows/windows-native.yml) builds
`tearleads_native.dll` on Windows in parallel with `core-wasm` so Windows CEF
persistence does not compile Rust after `core-wasm`). It also waits for native
purchase bridge compiles, Lean proofs, Rust/WASM core checks, the core's binding
and live-API tests, and Terraform checks when their paths change.

![Tearleads CI workflow structure: Build core (3 parallel slices in core-wasm.yml) fans out via use-core-wasm into Lint, Build and test, 11 Test jobs, 6 Web E2E shards, Postgres concurrency, Windows CEF persistence, and conditional binding tests and native builds; Static lint (lint-static.yml) and Protocol models run in parallel from the start; Detect required checks gates conditional Rust and WASM core, core bindings and live API, Windows native core (feeding Windows CEF persistence), Lean proofs, native, and Terraform jobs; all applicable jobs feed CI gate.](../diagrams/ci-workflow-graph.svg)

The Rust/WASM core checks are fourteen jobs from one matrix in
[`core.yml`](../../.github/workflows/core.yml), because one job for all of them
took 36 minutes: lint, the engine's `sync::` and remaining tests, the
`engine-wasm` tests, the CLI's tests, and the other crates' tests, then the
tests in five parts and the WASM, native, and CLI builds once more without the
billing feature. They run only when the core, or a file outside it that its
Rust code reads, has changed.

`Test core bindings and live API`
([`core-bindings.yml`](../../.github/workflows/core-bindings.yml)) also runs when
the API, the client SDK, or a package below them has changed. It restores the
WASM and the native library slices that `core-wasm.yml` has built, and compiles
only the Rust tests of the live-API suites.
[`ciCoreParts.test.ts`](../../scripts/checks/staticAnalysis/ciCoreParts.test.ts)
checks that no crate and no check is left out of these jobs, and
[`checkOssBilling.test.ts`](../../packages/core/scripts/checkOssBilling.test.ts)
does so for the crates with a billing feature. A new part belongs in that matrix.

The platform workflows are reusable and keep their standalone manual dispatch
entry points. `Lint` passes pull-request names to
`agent-tool branch check --pre-push` as stdin ref tuples, so the policy also
applies to pull requests from clones without hooks.

The API, app, client SDK, bob-and-alice, and chaos-monkey suites run in `Test
(...)` jobs of their own, and `Build and test` runs the remaining package tests.
It also runs the soft-reset fixtures, which `Lint` skips
(`CI_DEFER_SOFT_RESET_TESTS=1`) because they took a third of it. chaos-monkey
has a runner of its own though it is short, because its four scenario workers
each run an API and several clients, and beside other packages they pushed a
near-limit fastlane test past Bun's 5 s timeout. The client SDK suite also runs
whole: each of its two shards finished in under a minute, most of it setup, so a
second runner bought nothing. The API, app, and bob-and-alice suites split into
Bun shards (`--shard=1/3` and so on);
[`ciPolicy.test.ts`](../../scripts/checks/staticAnalysis/ciPolicy.test.ts)
checks that every sharded suite's shards are all present, that a suite's shards
share their other arguments, and that each sharded suite's `test` script passes
`--timings` with a committed table, so its shards split by measured per-file
durations rather than by file count; see [balancing shards by measured
time](audits/test-optimization.md#balance-shards-by-measured-time).
The gate requires both jobs, so the suites need no ruleset entries. Turbo
hashes each shard's arguments, so shards cache independently. Turbo serves
cached results from the GitHub Actions cache: a pull request reads entries
written on its own ref or on `main`, while `main` never reads an entry a pull
request wrote. The nightly `Uncached tests` workflow calls the entire CI
workflow with `force: true`, including Postgres,
Windows, native bridge compiles, and [protocol models](../../formal/README.md).
Manual workflow dispatches also bypass the cache.

CI runs the Postgres concurrency probe, soft-reset fixtures (`test:soft-reset`),
Windows CEF persistence probe, and Android purchase bridge compile as dedicated
root Turbo tasks, and the iOS compile as `app-capacitor#test:native-ios-ci`.
Each caches a successful verification without build artifacts, keyed on its
workspace source dependencies and external scripts. Windows and native tasks
also hash the hosted runner image version; Postgres hashes the service image.
The native release tests in `Lint` reuse the same `app-capacitor#test` task as
`Build and test`.

The iOS compile syncs a placeholder page instead of the web build, which only
the Android check builds and syncs. Its key therefore covers app-capacitor's
manifest, iOS project, Capacitor configuration, and locked plugin versions, but
not the web sources or workspace dependencies. It is a package task because
Turbo hashes the root manifest into every root task; app-capacitor's manifest
stays in, since it holds the check's command and Capacitor's sync hooks. It
keeps no Xcode build state between runs: restoring DerivedData from the Actions
cache still rebuilt every object file under the runner's Xcode 16.4.

The two pure TLC model passes run in the `Protocol models (...)` jobs of the
reusable [`protocol-models.yml`](../../.github/workflows/protocol-models.yml)
workflow with `CI_TURBO_PROTOCOL_CACHE=1`; `Lint` skips them
(`CI_DEFER_PROTOCOL_MODELS=1`). Their inputs include the formal models,
registry, checker scripts, tool pins, and Java runtime identity. The wrapper
validates the installed Java version and jar digest before every lookup,
including cache hits. The models split across three jobs
(`PROTOCOL_MODEL_SHARD=1/3` to `3/3`) by their
[recorded durations](../../formal/tla/README.md), each overlapping two TLC runs;
the negative controls run in one job overlapping four
(`PROTOCOL_TLC_PARALLELISM=4`; local runs default to two and check every
model). Each JVM's heap is capped so the overlapping runs fit in the runner's
memory, and each job starts its longest runs first. The shard and the
parallelism are part of the task hash, so each shard caches on its own and
changing either reruns the affected jobs.
[`protocolModelShards.test.ts`](../../scripts/checks/staticAnalysis/protocolModelShards.test.ts)
checks that the shards in the workflow cover the registry, each model exactly
once.
Implementation projections and conformance tests still run in `Lint`, while
standalone static-analysis, formal-map, duplication, ShellCheck, and
documentation checks run in
[`lint-static`](../../.github/workflows/lint-static.yml). Local
[`check:fast`](./verification.md#before-a-push) and the direct model commands
still execute TLC.

The `Web E2E (...)` jobs run the app-web Playwright suite in Chromium and the
`@themed-control` and `@cross-browser` tests in Firefox and WebKit across six
duration-balanced shards (`--shard=1/6` through `6/6`) passed to the app-web
`e2e` Turbo task.
[`runE2e.ts`](../../packages/app-web/scripts/runE2e.ts) and
[`e2eShards.ts`](../../packages/app-web/scripts/e2eShards.ts) partition the
suite from
[`packages/app-web/e2e-timings.json`](../../packages/app-web/e2e-timings.json)
using longest-processing-time bin packing, pinning Firefox and WebKit specs to
the final shard (`6/6`) so shards `1/6` through `5/6` install only Chromium;
see [Web E2E shards](audits/test-optimization.md#web-e2e-shards). Each shard
keeps Playwright's default two workers beside its three app servers and the
API.
Before downloading the `@tearleads/core` WASM artifact or installing browsers,
`Check Turbo cache`
([`isTurboCacheHit.ts`](../../scripts/testing/isTurboCacheHit.ts)) probes that
shard's task graph and skips both setup steps when every executable task
already hits cache (failing loudly on the missing browser for a clean re-run if
an entry is evicted mid-job); on a miss or forced run, it installs only the
browsers its listing uses
([`e2eShardBrowsers.ts`](../../packages/app-web/scripts/e2eShardBrowsers.ts)).
[`ciPolicy.test.ts`](../../scripts/checks/staticAnalysis/ciPolicy.test.ts)
checks that every shard runs, and each shard's log ends with its spec files'
summed test times, slowest first, for rebalancing. The gate requires the
job's aggregate result, so the shards need no ruleset entries. The Turbo task
depends on the app-web workspace builds and the API's runtime sources, so each
shard replays from the cache until a change reaches either. The
[push gate](./static-analysis.md#ci-and-the-push-gate) runs no tests, so CI is
the only place this suite runs automatically; `bun run test:turbo:e2e` runs it
whole locally.

Website-only source changes leave application unit-test and platform-verification
hashes unchanged. Version bumps also invalidate client bundle and browser-test
hashes because System Monitor reports every workspace's build-time version.
Shared UI changes invalidate the website and app consumers; shared validators
can also invalidate API and SDK
checks. Website deployment scripts are tested in `app-capacitor`, so changing
them invalidates its suite. Local screenshot captures feed only the website
build; CI does not recapture them.

A cache miss can still occur while `main` is producing a new result: a PR cannot
reuse another PR's cache or a task that has not finished. The
[GitHub cache access rules](https://docs.github.com/en/actions/using-workflows/caching-dependencies-to-speed-up-workflows#restrictions-for-accessing-a-cache)
apply to the Turbo cache bridge. A PR that starts its long suites before the
preceding `main` run finishes executes them; a later run reuses the results.
A running job does not indicate a cache miss: a hit still runs the job and
replays the task log. The web application build is
uncached because it embeds the current Git commit.

[`scripts/checks/ciPolicy.ts`](../../scripts/checks/ciPolicy.ts) owns path
selection. The shared `agent-tool ci gate` command evaluates
[`scripts/checks/ciGate.json`](../../scripts/checks/ciGate.json), which declares
required jobs and binds conditional jobs to the classifier’s exact outputs. A
platform job may be skipped only when successful change detection explicitly
marked it irrelevant. A failed, cancelled, missing, or unexpectedly skipped job
fails the gate. Changes to [`ci.yml`](../../.github/workflows/ci.yml),
composite actions under [`.github/actions/`](../../.github/actions/),
unlisted workflow files, CI scripts, tool pins, or
[`package.json`](../../package.json) fail closed and exercise every lane.
Edits to known reusable or standalone workflow files select only the
conditional lanes they affect (always-on lanes and `CI gate` still run). A
[`bun.lock`](../../bun.lock) change also exercises every lane, unless it only
rewrites workspace `version` fields, as a hand version bump does: the
classifier compares the merge base's and head's lockfiles with those fields
removed, so a dependency, resolution, integrity, or workspace-set change still
selects every lane, and a lockfile it cannot read or parse counts as changed.
A version bump inside a lane's paths, such as
[`packages/app-capacitor`](../../packages/app-capacitor/), still
selects that lane. CI runs on pull requests and `main` pushes only, so a
feature-branch push does not duplicate the pull-request run.

Require the aggregate gate rather than a path-filtered workflow: GitHub leaves
checks from skipped workflows pending, while skipped jobs can count as passing.
The aggregate checks the dependency results explicitly with `always()`.
See [GitHub's required-check guidance](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks).

The shared `agent-tool pr merge` helper reads the core checks from
`merge.requiredChecks` in [`agent-tool.json`](../../agent-tool.json). It
independently requires them to succeed in the CI workflow on the exact head it
will merge, and rejects any other reported failed or pending check. Missing
checks and API errors stop the merge. This also protects standalone helper
calls, where waiting only for the checks a ruleset requires would be
insufficient. It does not require the branch to contain the base's newest
commit: a base that moved during CI needs integration only when GitHub reports
a conflict. Two PRs that pass
separately can break `main` together, so CI also runs on every `main` push and
the `ship-pr` skill starts from `agent-tool repo base-health`. Update
[`agent-tool.json`](../../agent-tool.json) together with the ruleset when a
required check name changes.

The npm publish workflows for the client SDK and windowing packages start
from the same `main` push as CI. Their `Wait for CI` job waits for CI's run
on that commit
([`waitForCi.sh`](../../scripts/release/waitForCi.sh)), and the publish job
needs it, so a commit that fails CI never reaches npm. If npm already has the
package's version as its latest, as after most merges, neither job has anything
to do, and the first one ends at once
([`findNewVersion.sh`](../../scripts/release/findNewVersion.sh)).

`agent-tool pr checks --wait` waits up to `merge.checksTimeoutSeconds`, set to
3600. Uncached runs with workspace builds, sharded suites, Windows, and runner
queue time can outlast agent-tool's 15-minute default before `CI gate` finishes;
a wait that times out leaves checks pending and is not a CI failure. Pass
`--timeout <seconds>` only to override the policy for one wait.

When renaming or adding a required check, first verify that a PR reports it
under the new name, then update the ruleset and
[`agent-tool.json`](../../agent-tool.json). Open PRs must merge the workflow
change before they can satisfy the new gate. Preserve the ruleset's signature,
pull-request, deletion, and force-push protections when updating it.

## Roadmap stabilization gate

Before opening a new multi-PR roadmap after
[#4643](https://github.com/a2f0/tearleads/issues/4643), run the roadmap
stabilization gate against `origin/main`:

```sh
bun run metrics:stabilization-gate --ref origin/main --strict
```

This gate is an offline, first-parent Git check (not a per-PR merge blocker)
implemented in
[`packages/metrics/src/stabilization/stabilizationGate.ts`](../../packages/metrics/src/stabilization/stabilizationGate.ts)
and
[`packages/metrics/scripts/checkStabilizationGate.ts`](../../packages/metrics/scripts/checkStabilizationGate.ts).
It tracks two quality signals over a rolling 14-day window instead of raw
30-day fix percentage (which spikes during deliberate gap-closure sprints on
older code and stays noisy when PRs regenerate lockfiles or specs):

- **Recent-regression rate (`<= 15%` of merged PRs)**: share of first-parent
  commits in the 14-day window whose Conventional Commit subject starts with
  `fix` and whose modified/deleted non-generated lines (or adjacent parent line
  for pure insertions) blame back to a commit landed within the preceding 14
  days (`git blame --porcelain` on the parent commit). Fixes to older bugs or
  regenerated artifacts do not count as recent regressions.
- **Non-generated PR diff size (`median <= 800`, `p90 <= 2,500` lines)**:
  additions plus deletions across hand-authored files only, excluding lockfiles
  (`bun.lock`, `mise.lock`, `Cargo.lock`, `Gemfile.lock`),
  [`generated/`](../../generated/),
  [`packages/core/src/generated/`](../../packages/core/src/generated/),
  [`generatedNativeAbi.ts`](../../packages/core/src/generatedNativeAbi.ts),
  [`tearleads_native.h`](../../packages/core/include/tearleads_native.h),
  Drizzle migrations/snapshots,
  collector-generated metrics data (`codebaseLines.json`, `apiSurface.json`,
  `codeHealth.json`, `formalVerification.json` under
  [`packages/metrics/data/`](../../packages/metrics/data/), keeping
  hand-curated `milestones.json` counted),
  [`packages/performance/results/`](../../packages/performance/results/),
  `test-timings.json`, `e2e-timings.json`, Lean/keying vectors,
  `project.pbxproj`, and static ratchet baselines. Keeping non-generated diffs
  within these bounds preserves human reviewability.
- **Minimum sample (`>= 10` PRs)**: requires at least 10 merged PRs in the
  rolling 14-day window before declaring `PASS`.

If any criterion reports `HOLD`, finish stabilizing open regressions and split
oversized changes into smaller slices before starting the next large roadmap.
Override thresholds for exploratory checks with `--window-days`,
`--lookback-days`, `--min-prs`, `--max-regression-rate`, `--max-median-lines`,
`--max-p90-lines`, or `--json`.
