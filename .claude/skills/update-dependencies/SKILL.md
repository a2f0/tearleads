---
name: update-dependencies
description: Update dependencies or update everything in a repository, including runtimes, tools, and CI pins, with compatibility checks and safe previews; ship through review, CI, merge, and release verification unless a narrower scope is requested.
---

# Update Dependencies

Use the repository's package managers and installed `agent-tool`. Read `AGENTS.md`,
README, existing dependency-maintenance notes, linked setup/release documents,
and repository-owned upgrade skills before editing. Follow their hooks, version
policy, checks, and requested stopping point.
Update applicable dependencies throughout the repository, including workspaces
and examples. When asked to perform dependency updates, invoke the installed
[`ship-pr`](../ship-pr/SKILL.md) to complete review, PR, CI, and merge, then verify
the repository's normal merge-triggered publication or deployment. An explicit
narrower scope, such as inventory-only, local changes, or open-PR-only, takes
precedence. This default does not authorize standalone infrastructure applies,
deployments, or global tool changes. Default dependency-update merge subject:
`chore: update dependencies`, subject to repository title policy and any explicit
user subject.

Run noisy installs, checks, tests, and builds with
`agent-tool run --label <check> -- <command> [args...]` to retain full private
logs and return the original status with compact output. Inspect bounded excerpts
using `agent-tool logs <log>` and targeted searches for warnings and evidence;
a successful receipt does not establish a warning-free upgrade. Keep structured
audit/plan results, deployment previews, and review findings directly visible
when they drive a safety decision. Do not dump full suite logs into context,
silence warnings at their source, or change check scope to reduce output.

## Checkout setup

This shared workflow also handles natural-language requests to "update everything".
If the repository owns an `update-everything` wrapper, read and follow its extra
requirements; do not create an alias or overwrite that skill. The workflow works
from a standalone checkout with no workspace coordinator.

After a fetch, branch integration, or dependency pin change, check that the local
`agent-tool --version` matches the repository's declared pin before trusting its
commands or generated skills. A stale CLI can reject newer configuration keys.
After screening install scripts and hooks as below, run the documented frozen
install with the repository's pinned runtime. When the host's default runtime
differs from `.mise.toml` or another version pin, prepend the pinned tool's
`bin` directory to `PATH` and print the active version (such as `bun --version`)
inside install and test commands; count a check only when it ran on the pinned
runtime, since an older default can silently rewrite lockfiles or pass against
the wrong binary. For Bun projects, an already working
CLI can run `agent-tool bun install`; if it is missing or cannot parse the new
config, run the documented package-manager install directly. A known working
executable may capture it with `agent-tool --repo <checkout> run --label setup --
<install-command> [args...]`. Do not fetch an unpinned CLI, alter global tools, or
assume a sibling workspace exists. Verify the installed version afterward; if it
still differs, report the mismatch rather than deleting arbitrary dependencies.

After upgrading agent-tool, run the repository's skill/permission sync commands.
For each ownership manifest they do not refresh, run its installer directly:
`agent-tool skills install --harness <existing-scope> --apply` for
`.agent-tool-skills.json`, and `agent-tool permissions install --apply` for
`.agent-tool-permissions.json`, which keeps the scope that manifest records.
Preserve each harness scope, and commit the ownership manifests with any
generated files. When a release adds or retires a harness's rules file, name
the added or removed file in the PR so the reviewer sees the permission change.
A permissions manifest from before scopes
that records Claude and Codex, what `all` then wrote, gains `all`; when the
repository kept those two on purpose, install each with `--harness` instead,
and ask when its guidance does not say.
The manifests record the agent-tool version, so every upgrade changes them, even
when no skill or rule changed, and `skills check` and `permissions check` fail
until the sync records the new version. Hermes reads the shared `.agents/skills`
in a trusted project; the installer does not grant trust. If discovery is
unavailable, read those files directly rather than silently using a stale global
copy.

## Nonblocking execution

Use the harness's managed background execution for long finite checks, reviews,
push hooks, CI waits, and release verification; request completion notification
when available and retain its process handle plus agent-tool's log/receipt path.
Run `run-group` and reviews directly so their reports remain visible. A started
process is not a passed check: read its final status and required evidence before
shipping, and do not repeatedly poll when completion events are available.
Without harness background support, `proc start --label <name> -- agent-tool run
--label <check> -- <command> [args...]` records the outer process and captures
its output; inspect `proc list` and `logs` plus the inner run receipt to establish
completion and exit status. An exited process record alone does not prove success.
Use `proc stop`/`teardown` for owned leftovers; never stop another session's work.
These commands need no matrix workspace or global configuration change.

Keep independent compatibility groups moving while a producer release or an
external gate is pending. Only final adoption of that exact published release
must wait. Bound CPU/process-heavy concurrency to the machine's available budget;
a failed full suite needs diagnosis and a full-scope rerun, not larger timeouts,
fewer assertions, or a focused retry presented as suite recovery. Background
execution never bypasses an approval, a deployment preview, or exact-head review.

## Safety before execution

**Always dry-run before any infrastructure apply or deployment. Never destroy,
replace, or recreate a resource during an upgrade.** This includes Terraform,
OpenTofu, Wrangler, Ansible, other infrastructure tools, and effects triggered by
installation, tests, hooks, Git push, opening a PR, CI, or merging. Greenfield
projects and approval to ship do not waive this rule.

Before running project commands or pushing, trace their scripts, hooks, workflow
triggers, reusable workflows, and deployment commands. A dry-run flag alone is
insufficient: inspect tasks, provisioners, plugins, external programs, and actions
that can mutate despite preview mode. Avoid such a preview unless its effects
are proven read-only. Do not run destroy/delete, taint/replace, state removal,
backend migration, forced database reset, or an automatic "repair" that bypasses
the rule. Do not hide destruction with targeting, disabled refresh, ignored
changes, new resource identities, or weakened policy.

Preview with the proposed versions and complete configuration for each affected
environment, using its real backend/workspace/account, variables, inventory, and
resource identities. An empty local state, mocked credentials, validate-only run,
or bundle build cannot establish safety for production. Check the current baseline
as well when needed to distinguish existing drift from the upgrade. Keep state,
binary plans, JSON plans, and secret-bearing diffs out of Git and public reports.

If a preview proposes deletion or replacement, fails, is incomplete, omits
affected resources, or cannot establish safety, skip that dependency and its
coupled migrations. Restore only this task's edits to the affected compatibility
group, retain independent safe upgrades, and record the reason and affected
resources. Never apply to find out. A preview is not deployment authorization.

Before an authorized apply/deploy, verify the exact validated commit, toolchain,
configuration, environment, and current state still match the preview. Re-preview
after relevant changes or drift. CI must enforce the same order and stop on an
unsafe preview before mutation; a successful local preview does not excuse an
unguarded push- or merge-triggered deployment. Establish a narrowly scoped guard
when authorized and reviewable, or hold the affected upgrade before triggering
that workflow. Do not disable protections to ship. A plan must be inspected before
the operation; inspecting deployment logs afterward is too late.
An unsafe workflow triggered on every branch push also blocks pushing otherwise
independent upgrades until that trigger has a proven safe guard.

### Terraform and OpenTofu

Read core, provider, and module upgrade guides, including intermediate major
migrations. Regenerate provider locks with the pinned CLI, preserving supported
platform hashes. Backend initialization/migration is also subject to the safety
gate. Inspect external data programs and provisioners before planning.

Use a full refreshed saved plan with locking and the real variables, for example
`terraform plan -input=false -out=<private-plan>`; if using `-detailed-exitcode`,
0 and 2 are success, 1 is failure. Inspect `terraform show -json <private-plan>`.
Run `agent-tool dependencies check-terraform-plan <private-plan.json>` to check
supported JSON resource actions. It fails for every action containing `delete`,
including both replacement orders, unknown actions, incomplete/deferred plans,
failed checks, or opaque provider action invocations. It prints actions and
diagnostics without resource attribute values; it does not prove that a plan is
fresh, comprehensive, authentic, or that provider code has no hidden effects.
Older/unsupported plan formats that cannot establish completeness are skipped.
OpenTofu currently omits `complete` in its JSON format and is rejected by this
helper; report that limitation rather than adding a synthetic completeness flag.
Also inspect resource identity, drift, warnings, provider semantics, and any
effects outside resource actions. For an authorized apply, consume the exact
approved saved plan, not an uninspected newly generated plan.

Source: [Terraform JSON plan format](https://developer.hashicorp.com/terraform/internals/json-format).

### Wrangler and other deployment tools

Use the proposed pinned Wrangler for `wrangler deploy --dry-run` with the same
build/configuration/environment used by deployment. This checks bundling, not a
complete remote resource plan. Separately verify account, worker name, routes,
bindings and resource IDs against the existing deployment and read migration
semantics. Review Durable Object deleted/renamed classes, D1 schema/data
migrations, storage resources, queues, containers, and deployment integrations.
Never infer "no destruction" from a successful bundle. Resource removals,
replacement, or unprovable remote effects skip the affected group. Apply the
equivalent preview and identity checks to other tools rather than assuming they
share Terraform's guarantees.

Do not assume `wrangler d1 migrations list --remote` is read-only. The
implementation inspected for this skill initializes migration tracking with
`CREATE TABLE IF NOT EXISTS`; verify the pinned Wrangler version before using
the command. Verify database identity and compare migration files with the
database's configured migration tracking table through audited read-only
queries. A missing table, pending migration, or unverifiable schema/data
effects hold the affected upgrade/deployment group. Never initialize schema
merely to establish preview safety.

Wrangler runs a custom `build.command` again during deployment. Use supported
configuration referencing the same validated artifacts for both preview and
deployment, preventing another unvalidated build before upload. Bind the
artifacts, configuration, and pinned tool to the authorized commit, and recheck
their identities before upload and after relevant changes. Hold the affected
group if the pinned Wrangler cannot upload the validated output without
rebuilding it, or if the upload cannot be proven to match the preview.

Sources: [Wrangler command documentation](https://developers.cloudflare.com/workers/wrangler/commands/),
[D1 migration listing implementation](https://github.com/cloudflare/workers-sdk/blob/e3d186776fcc2e4b5cc4cfd7155591778a375957/packages/wrangler/src/d1/migrations/list.ts),
[migration table initialization](https://github.com/cloudflare/workers-sdk/blob/e3d186776fcc2e4b5cc4cfd7155591778a375957/packages/wrangler/src/d1/migrations/helpers.ts),
and [Wrangler custom builds](https://developers.cloudflare.com/workers/wrangler/custom-builds/).

### Web deployment caching safety

Whenever an upgrade deploys a site or Worker, verify before merging or deploying
to production (against a local preview such as `wrangler dev` or a
non-production tier), and repeat against the live site after deployment, that
missing files under long-lived asset paths (`/assets/`, `/_astro/`,
`/_next/static/`) return `404` without `immutable` or a long `max-age` across
all three request forms:

- plain `GET` for a nonexistent path under each prefix;
- navigation requests (`Sec-Fetch-Mode: navigate`): on Cloudflare Workers with
  `not_found_handling` set to `single-page-application` or `404-page` and
  compatibility date `2025-04-01` or later (or
  `assets_navigation_prefers_asset_serving`), unmatched navigations bypass the
  Worker script unless routed through it via the
  `assets_navigation_has_no_effect` compatibility flag (which still lets hits
  serve directly from static assets) or path-scoped `assets.run_worker_first`
  (such as `["/assets/*"]`, remembering that `_headers` does not apply to
  Worker-generated responses unless the Worker sets or forwards them); and
- conditional requests sending `If-None-Match` with the `ETag` returned by the
  missing path itself (or by its fallback document, such as `404.html` or the
  SPA `index.html`), expecting `404` without a long cache rule rather than a
  `304` that renews one.

Also confirm that an existing asset under each prefix still returns its expected
`Cache-Control` and security headers, and preserve genuine non-asset app routes
under those prefixes with short or revalidated caching rather than breaking them
with overly broad 404 rules. If a pre-deploy check fails because of the upgrade,
fix or hold the affected deployment group; report a pre-existing failure clearly
or fix it separately, and repair any live-site regression before considering the
deployment complete.

Source: [Cloudflare Workers static assets routing](https://developers.cloudflare.com/workers/static-assets/routing/).

### Ansible

Check controller Python, ansible-core, collections/roles, and target Python support
together; read porting guides. Inspect all tasks and invoked scripts before
`ansible-playbook --check --diff` with the real inventory and variables.
`check_mode: false` forces mutation even with `--check`; unsupported modules and
conditions based on registered results can omit effects. Inspect deletion,
recreation, service/data reset, and package removal semantics beyond the diff.
Skipped or opaque tasks are a safety gap, not a clean preview. Redact diffs.

Source: [Ansible check mode limits](https://docs.ansible.com/projects/ansible/latest/playbook_guide/playbooks_checkmode.html).

## Inventory and choose compatible targets

Record each dependency source, current resolved version, latest stable candidate,
selected target, compatibility constraints, upstream migration links, and checks
in the run ledger described under Report.
Query authoritative registries, official releases, support matrices, and migration
guides at execution time; do not treat remembered versions or prereleases as
latest stable. Inspect runtime requirements, peer dependencies, ABI/API changes,
platform availability, maintained release lines, and changed defaults, including
security, privacy/telemetry, data retention, and postinstall/native behavior.
Check transitive dependencies' peer/runtime constraints as well as direct ones. Unsupported
or unpublished targets stay pinned with an explanation.

Inventory manifests, locks, tool configuration, CI/reusable actions, containers,
scripts, deployment files, and executable documentation. Search duplicate version
pins and aliases, not just filenames; exclude vendored/generated snapshots unless
the repository owns their update process. Examples of sources to inspect:

| Ecosystem | Sources and compatibility group |
| --- | --- |
| JavaScript/TypeScript | All package.json dependency fields, overrides/resolutions, workspace catalogs, packageManager/engines, npm/Bun/pnpm/Yarn locks, Node/Bun pins, compiler and lint/build/test plugins |
| Toolchains | mise.toml/.mise.toml, mise.lock, .tool-versions, runtime version files, tool URLs/checksums, CI pins and container images; include every tool declared by mise, not just mise itself |
| Python/Ansible | pyproject/requirements, uv/Poetry/pip locks, Python pins, ansible-core, collection/role requirements, lint plugins and managed host constraints |
| Ruby/iOS | .ruby-version, Gemfile/lock, Bundler, CocoaPods, Podfile/lock, podspecs, Swift packages and Xcode/iOS deployment requirements |
| Infrastructure | Terraform/OpenTofu CLI constraints, provider locks/constraints, module versions/Git refs, Wrangler and Cloudflare integration dependencies |
| CI/system/native | Actions/reusable workflow refs, Docker tags/digests, OS images/packages, Rust/Cargo toolchain and locks, Go modules, Gradle/AGP/Kotlin/JDK and other repository-specific manifests |

Build connected compatibility groups before editing. Select the newest supported
combination, which can be older than an individual package's latest. Upgrade the
framework first or keep its compatible toolchain pinned; do not force peer
resolution, drop compatibility checks, or add blanket overrides to make installs
pass. Preserve source pin policy (exact version, digest, full Git SHA) and resolve
immutable pins from verified upstream releases. Preserve intentional runtime
minimums unless migration requires changing the support contract. Action runtime
upgrades can require newer self-hosted runners; preserve workflow permissions,
action inputs/outputs, caching, artifact semantics, and job names.

### Runtimes, compilers, and JS/TS tooling

Check developer tools' own dependencies too: a compiler release without its old
programmatic API may break test/lint runners that import it even when `tsc` passes.
Verify whether each version-bound caveat below still applies to the target
release before keeping or dropping a workaround.

- **Bun 1.5+**: check behavioral shifts observed from Bun 1.5.0: `Bun.serve()`
  and `Bun.build` default to production mode and newer CSS targets (compare
  built output before and after, check `cssTarget`, and confirm emitted CSS
  source maps do not break packaging steps expecting one map); `spyOn` copies
  the original function's own properties (which can fool property-based wrapper
  guards); `.rejects` and `.resolves` require `await`; re-mocking an
  already-loaded module with `mock.module()` can misbehave (see
  [oven-sh/bun#51349](https://github.com/oven-sh/bun/issues/51349));
  `Bun.spawnSync(...).exitCode` can be `null` (handle `null` instead of casting
  it away); and client `WebSocket` `close` fires on connection drop rather than
  on receiving a close frame (watch local Workers runtime tests, which can stall
  waiting for disconnect).
- **TypeScript 7.1+**: check programmatic compiler-API consumers before bumping
  (observed on TypeScript 7.1.2): `typescript/sync` crashes under Bun (see
  [oven-sh/bun#39747](https://github.com/oven-sh/bun/issues/39747); use
  `typescript/async` or run compiler-API tooling such as `dependency-cruiser`
  under Node); Astro projects typecheck with `@astrojs/ts-content-mapper` and
  `tsc --runExternalCode` rather than `@astrojs/check`; and verify
  schema/codegen tools (such as `openapi-typescript`) support TypeScript 6 or 7
  before upgrading a workspace package.

### Mobile and native toolchains

For React Native, use its version-specific upgrade guide/template diffs and
repository upgrade skills. Couple React and its renderer, native modules,
Metro/Babel, CLI, codegen, Hermes/New Architecture, CocoaPods/Bundler/Ruby,
Xcode/iOS deployment targets, and Android Gradle/AGP/Kotlin/JDK/SDK/NDK. For Expo,
use the chosen SDK's supported React Native/dependency matrix and its dependency
checks. Do not independently update framework-managed pods or generated native
files; use the framework's regeneration workflow and prove iOS/Android builds.
Permissive peer ranges alone do not prove native renderer or toolchain compatibility;
check the framework's actual supported versions and native implementation.
An unavailable native toolchain is a reported validation limit; do not claim the
group verified. See [React Native upgrading](https://reactnative.dev/docs/upgrading).

For Capacitor 9+ upgrades, pass `CAP_TELEMETRY_DISABLED=1` on `cap` commands
without changing machine-wide settings. Gitignore `ios/App/CapApp-SPM/symlinks`
and exclude it from formatters, linters, and review: `cap sync` creates symlinks
into `node_modules` that fail review and allow fixers to edit installed packages.
Rerun `cap sync` after dependency installs that change plugins. Verify Android
edge-to-edge bar icon contrast across all four `(app light/dark) x (system
light/dark)` pairs and across live theme changes—avoiding calls such as
`EdgeToEdge.enable` that overwrite app-chosen bar icon styles on configuration
change—and check iOS SwiftUI safe-area keyboard behavior. On disposable
`-read-only` Android emulators started for the test run, disable
`com.android.vending` (`adb -s <serial> shell pm disable-user --user 0
com.android.vending`) beforehand to prevent mid-test WebView auto-update kills.

### Ruby gems and Python/uv

For Ruby/Bundler upgrades, prefer targeted named gem updates
(`bundle update --conservative <gem>`) over unscoped `bundle update` so shared
dependencies stay unchanged unless required. Verify plist and XML serialization
compatibility when upgrading XML parsers (for example, `rexml` 3.4.5+ breaking
`CFPropertyList` 3.0.8 plist writes; recheck when updating either gem). Check
native-tooling security floors alongside test-stub coverage: from `fastlane`
2.242.0, keychain helpers call the `security` gem directly, so tests must stub
`Security::Command.run` (not only shell helpers) and must never touch the
machine's real keychain or signing identities.

For Python/`uv` lockfiles, run `uv audit --locked` across every supported target
platform and check controller and linter Python version ceilings (such as
`ansible-lint`) before bumping `.python-version`.

### Advisories and lockfile audits

Check current advisories with read-only ecosystem audits against the baseline and
proposed lockfiles, using the repository's configured registry/advisory sources.
Do not send private dependency metadata to an unconfigured or unauthorized service;
report the resulting coverage limit. Cover direct and resolved transitive dependencies,
including native/platform-specific binaries. Latest direct packages can still
pin vulnerable transitive versions. Trace each finding to its owning dependency,
verify affected versions, runtime conditions, and remediation in the maintainer's
advisory and fixed release. When the owner's range permits a fixed version, use a
targeted refresh with the lockfile's owning manager and preserve unrelated
resolutions; otherwise prefer a supported owner upgrade.
If the owner still pins a vulnerable version, a narrowly scoped security patch
override may be used only with API/ABI/runtime compatibility evidence and focused
regression checks of the actual affected integration. Document its rationale and
removal condition; a passing install or bundle alone is insufficient. Do not run
blind audit fixes or use blanket overrides to bypass compatibility constraints.
Report unresolved advisories and unavailable audit coverage accurately; current
direct pins or a partial clean audit do not
establish that the whole dependency graph is safe.

JavaScript audits (such as `bun audit`) do not inspect `Gemfile.lock` or
`uv.lock`, and lockfile audits alone miss Ruby's built-in default gems
(`Gem.default_specifications_dir`): upgrading a gem (such as `rdoc`) can drop a
dependency (such as `psych`) from `Gemfile.lock`, causing Ruby to silently load
an unpatched built-in copy. Audit both `Gemfile.lock` and unlocked built-in
default gems against `ruby-advisory-db` using the repository's pinned Ruby, and
pin affected built-in gems in `Gemfile` with a documented removal condition once
the pinned Ruby bundles the fixed version.

## Migrate and validate

Capture relevant baseline checks and warnings first, after screening their side
effects. Update one compatibility group at a time. Read the upstream instructions
for every breaking step; implement required source/config/schema migrations and
removed API replacements. Use the manager that owns each lockfile, on the selected
runtime, and inspect the resulting diff. For Bun lockfiles, change declared
versions with `agent-tool bun update <name[@version]>` and drop packages with
`agent-tool bun remove <name>`; both use the pinned Bun and refuse to add a
package. A new dependency goes through `agent-tool bun add <name@version>`, which
asks for approval; never introduce one by editing `package.json` and
reinstalling. For existing Bun catalog entries use
`agent-tool bun update --catalog default <name@version>...` (or the existing named
catalog). Name an explicit exact/ranged registry spec; keep `catalog:` references,
workspace membership, other entries, and peer compatibility contracts intact.
The helper refuses intake and ambiguous layouts and uses the owning manager to
refresh the lock; do not replace catalog references with direct versions.

For an already-resolved transitive registry package with an eligible owner range,
use `agent-tool bun update --resolved <name>...` with the owning Bun 1.4.4 or newer.
It selects every locked copy of those names, never a requested version or glob,
and accepts only a result with identical manifests and unchanged non-target lock
entries/metadata. It preserves release-age, overrides and patches. If an older
manager is pinned, or a required new child prevents a target-only result, this
path is unsupported: prefer an owning-dependency upgrade through the normal
helper, or obtain approval for an explicitly reviewed manager workflow. Do not
silently substitute a broad refresh or add a transitive package directly. Inspect
the receipt/logs and re-audit; a no-op or warning can leave an advisory unresolved.
Never hand-edit integrity hashes or lock entries.
Review intentional patches, overrides, and pins before removal; retain them until
upstream fixes and regression checks demonstrate they are unnecessary.
Avoid unrelated global installations or environment changes. Use task-local or
repository-scoped tools for testing changed runtime pins.
For published packages, also validate tarballs and consumer installs with their
documented supported package managers, including manifest/override syntax and
runtime requirements. A successful owning-manager install does not prove that
published metadata works for those consumers.

Run the repository's setup/hooks, frozen installs, lint, typechecks, tests, builds,
package/platform smoke checks, and relevant safe integration previews. Resolve
upgrade-related deprecation warnings at their source. Do not suppress warnings,
weaken tests, or disable checks; report remaining upstream/pre-existing warnings
with evidence and keep a target pinned when migration cannot be completed.
Add focused regression coverage when a migration changes behavior; avoid tests
that merely assert version strings. Re-run checks after repairs. Report checks
blocked by missing credentials, platforms, or external services accurately.
Re-audit the final resolved graph after migrations and repairs.

Confirm every inventory row is upgraded, already current, intentionally constrained,
or skipped with a concrete reason. Do not present an unresolved group as complete.
When upgrading agent-tool itself, install its managed skills with the same harness
scope and commit the ownership manifest; never edit generated managed skill copies.

When changes depend on another repository's release, ship the producer first and
confirm publishing and registry availability before pinning the consumer; include
its exact version/commit and API migration notes. Independent groups may proceed.
Complete the installed `ship-pr` workflow within the requested scope, including
independent review of every changed HEAD (except a post-clean base-merge and
versions-only HEAD that `agent-tool review carry` accepts, as `ship-pr` defines),
required CI and review feedback, merge, and verification of the merge's normal
publication or deployment. Do not stop at
an open PR unless the user requested that stopping point or a concrete blocker
prevents continuing. Check deployment safety again before push/open/merge;
shipping defaults do not waive the preview gates above.

## Report

Keep run-specific evidence in the upgrade PR body or a linked PR comment: the
inventory and old/selected versions, completed migrations, validation and warnings,
baseline/final audits and coverage limits, preview environment/commit/tool versions
and safe action summary, and skipped/constrained dependencies with reasons. Include
security overrides, their rationale and removal condition, and unresolved advisories.
If the user requested a scope that stops before a PR, provide this ledger in the
task report and honor that limit. For a sweep, keep one entry per repository,
including unready and unchanged checkouts, and use an existing tracking issue only
when explicitly requested. Never create an issue merely to store upgrade evidence.

Keep durable repository guidance focused on what the next upgrade needs: current
compatibility constraints, intentional pins/overrides, unresolved advisories, and
reusable repository-specific procedures. Prefer the existing maintenance document;
otherwise create `docs/dependency-upgrades.md` (or the repository's equivalent)
only when there is substantive guidance to preserve. For each constraint, record
its rationale, upstream advisory/migration/issue link or originating PR, and the
condition and check for removing or revisiting it. Do not copy version inventories,
audit output, validation/preview receipts, or dated run journals into that document.

On every upgrade, reconcile the existing maintenance document against the final
dependency graph and checks: update constraints in place, remove resolved entries,
and link the PR for historical evidence. Keep the root README focused on purpose,
setup, supported requirements, and normal usage, with a concise maintenance link
when needed. Keep dependency-maintenance guidance in `AGENTS.md` to a short
routing rule and link; do not accumulate upgrade reports in either entrypoint
or duplicate the maintenance document.

For shipping, report the branch, reviewed commit/verdict, PR, merge, publish/deploy
result, and final checkout state. Keep full logs private; never publish credentials,
state, or plan contents in any of these locations.
