# Static-analysis maintenance

Run `bun run check:fast` for the repository's analysis gates. The
`bun run test:static-analysis` fixtures exercise Git snapshot selection,
baseline validation, shell-script discovery, the [audit usage
receipt](audits/audit-usage-receipts.md) examples and skill links, the
[combined efficiency audit](audits/combined-efficiency-audits.md) links,
byte-for-byte parity of repo-owned skills across
[`.agents/skills`](../../.agents/skills/) and
[`.claude/skills`](../../.claude/skills/), and Turbo cache keys and CI shard
policy. Some fixtures start
nested processes: the Turbo cache fixtures run `turbo --dry-run`, and the
[timed-shard fixture](audits/test-optimization.md#balance-shards-by-measured-time)
runs `bun test --shard --timings` 18 times over a scratch package. They also
run in `check:fast`.

## CI and the push gate

[CI's](ci-merge-gate.md) `Lint` and
[`lint-static`](../../.github/workflows/lint-static.yml) split `check:fast`
([`scripts/checks/fastChecks.sh`](../../scripts/checks/fastChecks.sh)) via
`CI_FAST_CHECKS_PART`: `workspace` in `Lint` (`core-wasm`, Java/TLC, Node, Ruby,
`oasdiff`) and `static` in `lint-static` (source-only checks starting without
`core-wasm`). CI defers TLC to `Protocol models (...)` and soft-reset to `Build
and test`.

The pre-push hook is agent-tool's push gate. The tracked
[`pre-push`](../../scripts/git/hooks/pre-push) is the exact output of
`bun run agent-tool push-gate hook`; do not edit it. It runs agent-tool's
built-in guards first (installed hooks, managed skills and permissions, pushed
branch names, commit signatures, `Co-authored-by` trailers, and binary files
over the commits the push adds), then runs the `pushGate` steps in
[`agent-tool.json`](../../agent-tool.json) in order, stopping at the first
failure: quick static checks from `check:fast` (Biome, `typecheck:tools`, Knip,
file names, skill placeholders, Python usage, package assertions, canonical
ordering, icon-only buttons, OpenAPI generation and compatibility, API
migration history, formal maps, infrastructure parity, Ruby, ShellCheck,
Markdown, doc links), pushed source shape
([`lintPushedSourceShape.ts`](../../scripts/checks/lintPushedSourceShape.ts)),
and the [duplication ratchet](#duplication-ratchet).
`bun run agent-tool push-gate check` rejects steps that build, install, or run
tests, or a non-canonical hook. Tests, the workspace TypeScript build, the
SDK-backed promise lint, protocol models and projections, browser tests,
Terraform, and `lint:architecture` (which needs
[Node on `PATH`](verification.md#typescript-compiler)) run in CI only; every
gate step also runs in `check:fast`
([`pushGate.test.ts`](../../scripts/checks/staticAnalysis/pushGate.test.ts)).
Each push leaves per-step timings in `bun run agent-tool runs list` and warns
past `pushGate.budgetSeconds`.

The branch guard reads pushed refs (covering detached pushes; skipping
deletions and tags). CI's `Lint` job also checks PR branch names. Detached
pre-commit checks skip only branch naming. OpenAPI, Ruby, and ShellCheck steps
need [pinned tools](verification.md#pinned-tools) and fetched `origin/main` (or
`OPENAPI_BASE_REF`); `check:fast` also needs Java and TLA+.

`sh scripts/git/install-hooks.sh` installs the tracked hooks declared in
[`agent-tool.json`](../../agent-tool.json) via
`agent-tool hooks install --apply`. The root `postinstall`
([`scripts/git/postinstall.ts`](../../scripts/git/postinstall.ts)) does this on
a fresh clone outside CI when no hooks exist yet, never overwriting installed
hooks. On an existing checkout, compare installed hooks with
[`scripts/git/hooks`](../../scripts/git/hooks/), then run
`sh scripts/git/install-hooks.sh --adopt` once. `bun run agent-tool hooks check`
detects missing, edited, or stale copies. `ship-pr` refreshes hooks via `reset`
after merging; the push gate refuses stale copies.

Branch names, commit trust, and binary checks follow
[`agent-tool.json`](../../agent-tool.json). Commit messages also follow
commitlint. Temporary flag-day OpenAPI compatibility exceptions in
`openApiCompatibilityErrors.ignore` under [`scripts/checks`](../../scripts/checks/)
must name each entry's issue and removal condition in adjacent comments and
expire once the comparison base contains the new contract; an unused exception
fails both gates.

## Harness permissions

`bun run agents:sync` installs managed skills and runs
`agent-tool permissions install --apply`, writing Claude Code rules to
[`.claude/settings.json`](../../.claude/settings.json), Codex rules to
[`.codex/rules/agent-tool.rules`](../../.codex/rules/agent-tool.rules), and
ownership to
[`.agent-tool-permissions.json`](../../.agent-tool-permissions.json). Both
allow routine agent-tool commands (including post-merge `repo cleanup --apply`)
and explicitly forbid direct `gh pr merge`, `npm publish`, and `bun publish`
(`permissions.deny` in Claude, `decision="forbidden"` in Codex): merges must go
through the guarded helper in
[`AGENTS.md`](../../AGENTS.md#agent-tooling-and-shipping), and packages publish
through CI after a reviewed merge. Generated Codex rules avoid `prompt`
decisions so authorized `ship-pr` runs can finish in `never` approval mode;
other consequential commands keep user policy (see the upstream
[permissions guide](https://github.com/a2f0/agent-tool/blob/4fb7feda9278877677fc532542cb505a4d4f3129/docs/permissions.md)).
Never edit generated rule files; rerun `bun run agents:sync` after changing the
agent-tool pin or [`agent-tool.json`](../../agent-tool.json).
`bun run agents:check` runs in `check:fast`, CI, and the push gate.

`permissions.executables` in [`agent-tool.json`](../../agent-tool.json)
classifies installed CLIs invoked via
`bun run agent-tool bun x <name> [--cwd <package>] -- [args...]` (never bare
`bunx`/`bun x`, which can download packages):

| Executable | Class | Installed in | Guidance |
| --- | --- | --- | --- |
| `tsc` | `local`: allowed | root | [`AGENTS.md`](../../AGENTS.md) and [client SDK seams](client-sdk/client-sdk-seams.md) type checks |
| `commitlint` | `local`: allowed | root | [`AGENTS.md`](../../AGENTS.md) PR title check |
| `cap` | `local`: allowed | [`packages/app-capacitor`](../../packages/app-capacitor/) | [Maestro](../../packages/app-capacitor/maestro/README.md) native syncs |
| `wrangler` | `release`: no generated allow rule; follows user policy | [`packages/api`](../../packages/api/), [`packages/app-web`](../../packages/app-web/), [`packages/metrics`](../../packages/metrics/), [`packages/website`](../../packages/website/), [`packages/witness`](../../packages/witness/) | [Worker deletion](operations/greenfield-reset.md) and [log tails](api/api-request-cost.md); it can also deploy |

Classify each executable by its riskiest subcommand and register it here and in
[`agent-tool.json`](../../agent-tool.json) before citing it in guidance.

## Documentation links

`bun run lint:doc-links` (in `check:fast` and the push gate) reads every tracked
Markdown file except managed skill copies and fails on:

- a relative link or image whose target is not a tracked file or directory
  (`git add` a new target first);
- a fragment naming no heading or explicit anchor (GitHub slug rules), or a
  `#L<n>` line past end-of-file;
- a link to `https://github.com/a2f0/tearleads/{blob,tree}/main/...` whose
  path or fragment fails the same checks;
- in [`docs/`](../) and [`formal/`](../../formal/), a bare code span naming an
  existing repository path (link it, e.g.
  [`packages/crypto/src/identity/challenge.ts`](../../packages/crypto/src/identity/challenge.ts);
  globs, braces, and placeholders are skipped — in published docs prefer one
  link per file over brace notation);
- an inline link whose text is one code span naming a declaration (`Name` or
  `Name(args)`, e.g.
  [`TearleadsOptions`](../../packages/client-sdk/src/TearleadsOptions.ts))
  missing at top level (or outside `#L`) in its TS/JS target. File-name text
  and dotted member text are skipped: link a member via its interface name.

Remediation and review workflow:

1. Run `bun run lint:doc-links -- --fix` to link code spans and relink uniquely
   moved symbols, then run `bun run lint:markdown`. Rewrap paragraphs pushed
   past 80 columns by hand (tables are exempt), keeping each `](` destination
   on its line.
2. For a missing target, trace renames with
   `git log --diff-filter=R --name-status -- <old-path>` or symbol search;
   delete the reference only if the code is gone. For a broken symbol link that
   `--fix` cannot disambiguate, find the moved/renamed declaration or link the
   file name. For a renamed heading, grep the repo for the old slug.
3. Run `bun run lint:doc-links -- --external` (networked, not in gates) when
   editing links or releasing docs. It fails only on 404, 410, or unknown host;
   treat `unverified` (401/403/429/5xx/timeouts) as leads to inspect in a
   browser, and pin cross-repo file links to commits when cited content matters.
4. For docs published under `/docs/` via
   [`packages/website/src/technicalDocs.ts`](../../packages/website/src/technicalDocs.ts),
   run
   `bun run agent:run --label website-tests -- bun run --cwd packages/website test`
   (checks built root-relative links and unique titles/descriptions). For layout
   edits, check a long doc and a table-heavy doc at desktop and 390px in light
   and dark modes (no horizontal page scroll). Any published doc outside
   `docs/*.md` and `formal/*.md` needs `build` and `test` inputs in
   [`packages/website/turbo.json`](../../packages/website/turbo.json).

## Source shape

`bun run lint:source-shape` checks tracked working files; `--staged` checks the
index and `--range <base>..<head>` checks changed files in the right-hand
commit, reading baselines from the same Git snapshot. Renames check both paths.
Changing
[`scripts/checks/sourceShapeBaseline.json`](../../scripts/checks/sourceShapeBaseline.json)
or [`.agent-tool-skills.json`](../../.agent-tool-skills.json) triggers a full
scan. Remove suppression counts and star-export specifiers with the constructs
they allow.

Default budgets are 500 lines and 20,000 bytes (40,000 bytes for Markdown,
25,000 bytes for production `.rs` files, and 800 lines / 36,000 bytes for Rust
test and fixture files: `tests/**`, `tests.rs`, `test.rs`, `fixtures.rs`,
`fixture.rs`, `test_*.rs`, `tests_*.rs`, `*_tests.rs`, `*_test.rs`,
`*_fixtures.rs`, `*_fixture.rs`, `*_fixture_*.rs`, and `*_test_helpers.rs`).
Suppression scanning also covers `.rs` files for `TODO` comments and
`#[allow(...)]`, `#[expect(...)]`, or `#[cfg_attr(..., allow|expect(...))]`
attributes naming `clippy::too_many_arguments` (`rustTooManyArguments`),
ratcheting downward in
[`scripts/checks/sourceShapeBaseline.json`](../../scripts/checks/sourceShapeBaseline.json).
Non-wire `&Value` and `&[Value]` function parameters in non-test `.rs` files
under
[`packages/core/crates/tearleads-engine/src/sync`](../../packages/core/crates/tearleads-engine/src/sync/)
and
[`packages/core/crates/tearleads-engine/src/admin`](../../packages/core/crates/tearleads-engine/src/admin/)
(outside filename-matched test/fixture files, `#[cfg(test)] mod <name>;`-gated
modules, and explicit wire, HTTP, JSON-parse, and WebSocket-codec boundary
modules defined in
[`scripts/checks/rustValueParamScan.ts`](../../scripts/checks/rustValueParamScan.ts))
likewise ratchet downward to exact counts via `rustNonWireValueParams`.
File-size allowances are exact: lower a shrunk file's allowance in the same
commit, remove it once within budget, and explain any reviewed bump. Directories
are likewise capped at 60 direct non-excluded tracked files (`directoryFileCounts`
in
[`scripts/checks/sourceShapeBaseline.json`](../../scripts/checks/sourceShapeBaseline.json)
ratchets legacy grab-bag folders downward to exact counts and fails if a folder
grows past its allowance or omits a reduction). Because GitHub does not require
up-to-date branches before merge, two concurrent PRs adding or removing files in
the same baselined (or 59–60 file) directory can merge cleanly yet leave an
out-of-date count on `main`: verify merged with fresh `main` when changing
`directoryFileCounts` or landing near the 60-file boundary, and fix `main`
forward by splitting files or refreshing the exact count if concurrent merges
collide. Intentional
holistic exceptions:
[`packages/client-sdk/src/index.ts`](../../packages/client-sdk/src/index.ts),
[`scripts/architecture/subsystems.ts`](../../scripts/architecture/subsystems.ts),
[`dependency-cruiser.config.ts`](../../dependency-cruiser.config.ts), and
[`formal/tla/document-sync/DeferredTailSettlement.tla`](../../formal/tla/document-sync/DeferredTailSettlement.tla)
(every `.tla` under [`formal/tla/`](../../formal/tla/) must be a registered
model in
[`scripts/checks/checkProtocolModels.sh`](../../scripts/checks/checkProtocolModels.sh)).
Split grouped re-exports and copy catalogs by area instead (as in
[`packages/validators/src/response/areas/`](../../packages/validators/src/response/areas/)
and
[`labels.ts`](../../packages/app/src/mini-apps/explorer/labels.ts) /
[`packages/app/src/mini-apps/explorer/shared/`](../../packages/app/src/mini-apps/explorer/shared/)).

Generated and tool-owned outputs (OpenAPI artifacts, Drizzle migrations,
`test-timings.json`, `duplicationBaseline.json`,
Lean vectors, Xcode project, and skills in
[`.agent-tool-skills.json`](../../.agent-tool-skills.json)) are excluded via
`ignoredPathPatterns` in
[`scripts/checks/lintSourceShape.ts`](../../scripts/checks/lintSourceShape.ts).

## Duplication ratchet

`bun run lint:duplication` (in `check:fast` and the push gate) checks per-dir
duplicated lines (duplicate blocks plus parametric clones, tests included —
`bun run agent-tool deslop --by-dir --include-tests`) against
[`scripts/checks/duplicationBaseline.json`](../../scripts/checks/duplicationBaseline.json).
A directory fails above `max(entry, 100)`; lower counts pass and are listed.
Counts are non-recursive and read from the working tree (CI's `lint-static` is
the authority); a copied block counts in every directory holding a copy.

Reuse code when copies share a concept, lifecycle, and error contract.
Otherwise record rises — or lock in cleanup drops — with
`bun run lint:duplication -- --apply` and justify any raised entry in the PR
body. On a baseline merge conflict, merge the base, run
`git checkout --theirs -- scripts/checks/duplicationBaseline.json`, and rerun
`--apply` instead of hand-merging.

Because merges do not require an up-to-date branch, a PR whose `--apply`
recording lowered any entry can race a concurrent merge that adds copies under
the old room. Just before merging such a PR, verify the merged tree in a
scratch worktree outside the checkout:

```sh
git fetch origin main &&
  git worktree add --detach <scratch> HEAD &&
  git -C <scratch> merge --no-commit origin/main &&
  (cd <scratch> && "$OLDPWD/node_modules/.bin/agent-tool" deslop \
    --baseline scripts/checks/duplicationBaseline.json)
git worktree remove --force <scratch>
```

If that conflicts or fails, merge the pinned base and record again. If two
concurrent PRs ever break `main`, fix forward with `--apply` naming both PRs.
`countVersion` bumps require `--apply` in the agent-tool upgrade PR. Note one
scanner blind spot: blocks with >12 copies stop being counted, so review sharp
drops as closely as rises.

### Multi-wave deslop campaigns

Run multi-wave cleanup campaigns with the managed `deslopify-refactor` skill
(and its `references/campaigns.md`), observing these Tearleads specifics:

- **Survey & baselines**: rank hotspots with
  `bun run agent-tool deslop --by-dir --include-tests --limit 40` and
  `bun run lint:knip:production`; cross-check
  [`scripts/checks/duplicationBaseline.json`](../../scripts/checks/duplicationBaseline.json)
  and
  [`scripts/checks/sourceShapeBaseline.json`](../../scripts/checks/sourceShapeBaseline.json).
  Record lower counts per slice (`bun run lint:duplication -- --apply`), lower
  shrunk budgets in
  [`sourceShapeBaseline.json`](../../scripts/checks/sourceShapeBaseline.json)
  in the same commit, and check [`packages/core`](../../packages/core/) Rust
  slices with `bun run --cwd packages/core lint:rust` and `cargo test`.
- **No nested agent worktrees**: never run parallel workers with
  `isolation: "worktree"` inside the checkout — Biome picks up the nested
  `biome.jsonc` and fails. Use standalone clones outside the checkout
  (`~/github/tearleads-deslop<wave>-<slice>`), with the orchestrator running
  pushes one at a time and merging serially.
- **Test-consolidation coverage parity**: keep test consolidation out of
  production-edit slices; rebuild `@tearleads/client-sdk` first for API/app
  tests; run `API_DATABASE=memory bun test <dirs> --timeout=15000 --coverage
  --coverage-reporter=lcov --coverage-dir=<scratch>/<base|branch>` from
  [`packages/api`](../../packages/api/) (or match the target workspace's `test`
  env/timeout) at merge base and branch head. Bun omits `*.test.ts` and `BRDA`
  branch records, so report line-only coverage and prove each consolidated
  security assertion fails with its guard reverted.
- **End-of-campaign metrics**: title slices
  `refactor(<scope>): deslop <topic>` or `test(<scope>): deslop <topic>`, and
  run `bun run metrics:lines --pr <n1> --pr <n2> --agent "<agent>" --effort "<effort>"`
  once at the end from fetched `origin/main` (not after every wave, avoiding
  conflicts with `full-optimization` epochs on
  [`codebaseLines.json`](../../packages/metrics/data/codebaseLines.json)), then
  publish per
  [cleanup passes](../../packages/metrics/README.md#cleanup-passes).

## Skill placeholders

Skill Markdown under [`.claude/skills`](../../.claude/skills/) and
[`.agents/skills`](../../.agents/skills/) must not contain `$0`–`$9` or
`$ARGUMENTS` (braced or not): Claude Code substitutes skill arguments into them,
corrupting snippets like `awk '{ print $1 }'`. Use `cut`, `sed`, or named
variables instead. Enforced by `bun run lint:skill-placeholders` in
`check:fast`.

## Python usage

Tooling is Bun TypeScript or shell; nothing needs Python.
`bun run lint:python-usage` (in `check:fast` and the push gate) fails on Python
files, manifests (`pyproject.toml`, `requirements.txt`, `Pipfile`,
`.python-version`), interpreter commands/shebangs, Python code fences, OS/pip/uv
installs, or the GitHub Action that sets up Python. Capitalized prose
("Python") passes; lowercase counts as a command. Patterns and the narrow
allowlist live in
[`scripts/checks/pythonUsage.ts`](../../scripts/checks/pythonUsage.ts); managed
skills in [`.agent-tool-skills.json`](../../.agent-tool-skills.json) are
skipped.

## Canonical ordering

`bun run lint:canonical-ordering` scans
[`packages/crypto/src`](../../packages/crypto/src/) and
[`packages/client-sdk/src/data`](../../packages/client-sdk/src/data/) (non-test
sources) for locale-less `localeCompare` and `Intl.Collator`. Sort values that
feed hashes, Merkle roots, or signatures with
[`compareCanonicalStrings`](../../packages/crypto/src/primitives/canonicalOrdering.ts)
in TS and
[`compare_canonical_strings`](../../packages/core/crates/tearleads-core/src/canonical/ordering.rs)
in Rust (matching UTF-16 code-unit order). Roots live in
[`scripts/checks/canonicalOrdering.ts`](../../scripts/checks/canonicalOrdering.ts).

## API migration history

`bun run lint:api-migrations` (in `check:fast`) compares
[`packages/api-shared/drizzle`](../../packages/api-shared/drizzle/) against
`API_MIGRATIONS_BASE_REF`, `OPENAPI_BASE_REF`, PR base, or `origin/main` merge
base. Branches may only append newer migrations; editing/removing base files or
rewriting journal entries fails
([`scripts/checks/apiMigrationHistory.ts`](../../scripts/checks/apiMigrationHistory.ts);
see [schema migrations](api/api-persistence.md#schema-migrations)).

## Database schema reference

`bun run lint:database-reference` (in `check:fast`) verifies
[`generated/database/postgres.json`](../../generated/database/postgres.json)
and [`generated/database/sqlite.json`](../../generated/database/sqlite.json);
run `bun run generate:database-reference` to refresh them. Postgres comes from
[`describeSchema.ts`](../../packages/api-shared/scripts/describeSchema.ts);
SQLite is parsed from
[`packages/core/crates/tearleads-client/src/schema/tables/`](../../packages/core/crates/tearleads-client/src/schema/tables/mod.rs)
and
[`migrations_registry.rs`](../../packages/core/crates/tearleads-client/src/schema/migrations_registry.rs)
via `bun:sqlite`.
[`generateDatabaseReference.ts`](../../scripts/docs/generateDatabaseReference.ts)
fails on missing table comments, undocumented columns, unknown `Columns:` /
`Enums:` / `Indexes:` targets (including mismatched partial `where` predicates),
or tables missing from `TABLE_GROUPS`. `bun run test:database-reference` tests
the parsers and rules.

## Docs diagrams

`bun run lint:diagrams` (in `check:fast`) checks
[`docs/diagrams`](../diagrams/README.md) SVGs against `bun run generate:diagrams`
([`syncDocsDiagrams.ts`](../../packages/website/scripts/syncDocsDiagrams.ts)):
matching `<style>`, font stack, ids, vocabulary classes, title, canvas, and
`viewBox`. Covered by website `bun test`.

## Shell scripts

`bun run lint:scripts` (in `check:fast` and the push gate) runs ShellCheck over
all tracked `.sh` files and shell shebangs (stage new files first). Explicit
exceptions live in
[`scripts/checks/shellScripts.ts`](../../scripts/checks/shellScripts.ts)
(currently only
[`packages/app-capacitor/android/gradlew`](../../packages/app-capacitor/android/gradlew)).

## On-demand CodeQL scan

CodeQL runs on demand (not in CI) via
[`scripts/checks/runCodeqlScan.sh`](../../scripts/checks/runCodeqlScan.sh),
which archives `SCAN_REF` (default `HEAD`) outside the checkout under
`$HOME/codeql-reports/`, requires Node on `PATH` and `CODEQL_CLI` (or `codeql`
on `PATH` / `~/.local/share/codeql/<version>/codeql/codeql`; verify SHA-256
before extracting a bundle), and writes `results.sarif`, `timing.txt`, and
extraction/analysis logs. For an uncommitted working-tree scan, snapshot
tracked/untracked source outside the checkout instead of archiving.

SARIF triage checklist:

- Read `results.sarif` programmatically; resolve rule metadata from
  `tool.driver.rules` or `tool.extensions`; keep rule ID,
  `properties.security-severity`, start/end regions, related locations, and
  each separate `codeFlows[].threadFlows[]` path without merging traces.
- Inspect the scanned snapshot, callers, and consumers before classifying an
  alert as actionable, false positive, or needs-investigation; do not dismiss
  all tests/config automatically or carry over prior false-positive rulings.
- Verify performance alerts with bounded local probes without network or real
  DB access; keep `results.sarif` untouched and write `report.md` beside it
  noting archive scans lack installed dependencies/generated types and do not
  validate crypto/protocol invariants or unscanned languages.

## Scope

The gates include production Knip, scoped promise lint, and architecture
checks; CodeQL runs on demand via
[`scripts/checks/runCodeqlScan.sh`](../../scripts/checks/runCodeqlScan.sh)
([above](#on-demand-codeql-scan)). Strict Knip mode, private-export checks for
root tooling, full [subsystem-table](../subsystems.md#registry) generation, and
grouped dependency bots are out of scope. Add focused architecture regression
tests for boundary changes. Dependency advisories follow the
[dependency audit policy](audits/dependency-audit.md).
