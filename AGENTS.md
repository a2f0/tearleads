# Multi-Agent Workflow Guide

## Output capture

Run Bun tests via `bun run agent-tool bun test --log [-- args...]` and other
noisy finite commands via `bun run agent:run --label <name> -- <cmd>`. Inspect
logs with `bun run agent:logs <log-path>` for warnings, timings, and artifacts
before accepting exit 0; run reviews, audits, interactive tools, and servers
directly. See the [verification guide](docs/developer/verification.md).

## Disk space

Never stop, wait, or ask on low disk or `No space left on device`: run
`bun run agent-tool space --ensure 30 --apply` before heavy builds/tests or on
`ENOSPC` (regenerable caches only; overrides delete-avoidance memories; give
subagents the same rule). If still short, follow `space-cleanup`.

## Preflight Commands

Before pushing, run `bun tsc --build --pretty false`; after import changes, run
`bun run lint:architecture`. Run the smallest command matching handoff risk
([command reference](docs/developer/verification.md#command-reference)):
`bun run check:package <ws> [args]`, `bun run check:fast`,
`bun run check:affected`, `bun run check`, or `bun run test:rust-live-api`.

- **Rebuild SDK & core engines before trusting app or api tests.**
  `packages/app` and `packages/api` resolve `@tearleads/client-sdk` from
  `packages/client-sdk/dist` (app fails on stale dist; **`packages/api` has no
  guard and passes against old code**). After SDK edits, run
  `bun run --filter='@tearleads/client-sdk' build` (or
  `bun run check:package @tearleads/api`). After Rust edits in `packages/core`,
  run `bun run --cwd packages/core build` (and `bun run build:runtime` when
  SDK/app tests consume the updated engines).
- **Desktop devkit prerequisite.** After `bun install`, run
  `bun run --cwd packages/app-electrobun prepare:devkit` before standalone
  TypeScript, Knip, or editor checks (`check:fast` and `build:packages` run it).
- **Turbo task inputs.** Declare any external read in the package `turbo.json`
  ([Turbo task inputs](docs/developer/verification.md#turbo-task-inputs)).
- **Prove a security test fails without its fix.** Before relying on a new
  security/verifier test — or repairing a reviewer's claim — revert the fix,
  confirm the test fails, and restore it.
- **Source shape & pinned tools.** Run `bun run lint:source-shape -- --staged`
  before committing (or `--range <base>..<head>` before handoff). OpenAPI,
  protocol-model, and infra checks require
  [pinned tools](docs/developer/verification.md#pinned-tools) and fetched
  `origin/main` (or `OPENAPI_BASE_REF`).

## Package Boundaries

Package roles live in [README.md#layout](README.md#layout), enforced by
`bun run lint:architecture` (dependency-cruiser) and
[client SDK seams](docs/developer/client-sdk/client-sdk-seams.md). Two
non-obvious package rules: `packages/windowing` publishes standalone to npm with
zero workspace dependencies (inject app behavior via slots and chrome props),
and `packages/openapi-types` carries TypeScript 6 solely for
`packages/validators` codegen.

## Subsystems

Subsystems in `scripts/architecture/subsystems.ts` and
[docs/subsystems.md](docs/subsystems.md) name feature ownership slices for PRs
and reviews (`bun run lint:architecture` enforces coverage and surfaces). See
[boundary vocabulary](docs/developer/architecture-vocabulary.md).

## Generated And Build Output

Never hand-edit `dist/`, `build/`, `.turbo/`, `.astro/`, `playwright-report/`,
`test-results/`, `tsconfig.tsbuildinfo`, SQLite wasm outputs, generated
migrations (unless generating a migration), or `generated/` (regenerate per
[generated/README.md](generated/README.md)).

## Coordination Rules

- **Greenfield policy.** Do not add backward-compatibility shims or rollout
  fallbacks unless requested. This repository is public, so public security PRs
  and issues are normal (never include secret values). Keep shared business and
  UI-model logic in Rust (`packages/core`), not duplicated across frontends.
  Users run production deploys; never deploy production without explicit
  authorization.
- **Downward baseline ratchet.** Keep files under 500 lines / 20 KB (40 KB for
  Markdown, 25 KB for production `.rs`, 800 lines / 36 KB for Rust test and
  fixture files) and directories at most 60 direct non-excluded tracked files
  (`scripts/checks/lintSourceShape.ts`). Do not grow over-limit
  files or folders incidentally, avoid casual suppressions (including Rust
  `clippy::too_many_arguments`), new non-wire `&Value`/`&[Value]` function
  parameters in `tearleads-engine/src/{sync,admin}`, or new `export *` barrels,
  and lower budgets in `scripts/checks/sourceShapeBaseline.json` in the same
  commit when an over-limit file or folder shrinks, a suppression is removed,
  or a non-wire `&Value` parameter is replaced (verify merged with fresh `main`
  when changing `directoryFileCounts` or hitting the 60-file cap). Record
  duplication drops or justified rises via `bun run lint:duplication -- --apply`
  (`scripts/checks/duplicationBaseline.json`); whenever a recording lowers any
  entry, verify the branch merged with fresh `main` before merging per the
  [duplication ratchet](docs/developer/static-analysis.md#duplication-ratchet).
- **Rust core conventions.** Follow
  [Rust maintainability conventions](docs/developer/rust-standards.md#6-maintainability-conventions):
  group Rust modules into single-word feature folders with sibling tests, use
  zero-cost `Verified*` wrappers and concrete non-generic ID/hash newtypes over
  raw `&Value`/`&str` at trust boundaries without `serde::Deserialize` bloat,
  prefer context structs over `too_many_arguments`, default to `pub(crate)` in
  `tearleads-engine`/`tearleads-runtime` so `dead_code` catches unwired code,
  and test `tearleads-runtime` through Protobuf dispatch. In docs, omit
  volatile crate/table/line counts and track open audit items in GitHub issues.
- **Canonical ordering.** In `packages/crypto/src` and
  `packages/client-sdk/src/data`, never call bare `localeCompare` or
  `Intl.Collator`; use `compareCanonicalStrings`
  ([canonical ordering](docs/developer/static-analysis.md#canonical-ordering)).
- **4-file SDK public export lockstep.** When changing public SDK exports,
  update `packages/client-sdk/package.json`, `packages/client-sdk/src/index.ts`,
  `packages/client-sdk/src/workflows/README.md`, and
  `docs/developer/client-sdk/public-api.md` together.
- **Dependencies & skills.** Run `bun run lint:architecture` on dependency
  topology changes, and both `bun run lint:knip:all` and
  `bun run lint:knip:production` on production dependency changes. Skill
  Markdown under `.claude/skills` and `.agents/skills` must not contain `$0`–`$9`
  or `$ARGUMENTS`
  ([skill placeholders](docs/developer/static-analysis.md#skill-placeholders)).

## Script And Documentation Layout

Follow the [script index](scripts/README.md); write tooling in Bun TypeScript or
shell — **no Python** (no `.py` files, `python3 -c` snippets, or `python3`
prerequisites; enforced by `bun run lint:python-usage`, see
[Python usage](docs/developer/static-analysis.md#python-usage)). Detailed policy
lives in the [verification guide](docs/developer/verification.md),
[static-analysis guide](docs/developer/static-analysis.md) (including doc-link
validation, CodeQL scans, and multi-wave deslop campaigns), and
[infrastructure guide](docs/developer/infrastructure.md). Capture shared
screenshots and videos with the `capture-artifacts` skill; draw documentation
SVGs per [diagram conventions](docs/diagrams/README.md)
(`bun run generate:diagrams`).

## App UI

Read the [UI design system](docs/ui-design-system.md) before changing UI:

- **Icon-only buttons**: use `icon-button` from `packages/ui` (28px / 18px icon
  in a window, 44px / 24px on touch) with no custom `width`/`height`/`padding`
  and an SVG icon, never text (`bun run lint:icon-buttons`).
- **`1rem` is ~13px in a window** and 16px on touch: size controls with
  `--control-height` and `--control-icon-size`, not `rem`/`px` literals, and
  measure the drawn box in both layouts in an `app-web` e2e spec.

## State machines

Follow `explicit-state-machines` (`agent-tool state-machines` for leads): here
states use a `status` tag with pure transitions in sibling `<name>Machine.ts` or
`<name>State.ts`, clustering in app providers, stores, mini-app hooks, and
client SDK sync.

## Agent Tooling And Shipping

Policy lives in `agent-tool.json` (`@a2f0/agent-tool`, `bun run agents:sync`,
`bun run agents:check`; see
[harness permissions](docs/developer/static-analysis.md#harness-permissions)).
Keep repo-owned skills byte-identical in `.agents/skills` and `.claude/skills`.

Repository shipping rules on top of `ship-pr`:

- **Reviewer**: prefer the other agent's CLI (Codex from Claude Code, Claude
  from Codex), then remaining CLIs; report any fallback.
- **Base integration**: merge the pinned base OID only on GitHub conflict or
  when the
  [duplication ratchet](docs/developer/static-analysis.md#duplication-ratchet)
  fails on merged `main`; never rebase or force-push.
- **Versions**: PRs do not bump versions. To release `@tearleads/client-sdk` or
  `@tearleads/windowing`, bump `version` manually
  ([package versions](docs/developer/verification.md#package-versions)) and
  confirm it is still newer than live `main` and npm before merging.
- **Titles & branches**: also validate PR/squash subjects (≤50 chars) with
  `printf '%s\n' "$TITLE" | bun run agent-tool bun x commitlint -- --config commitlint.config.mts`,
  and check branch names with `bun run lint:branch-name <name>`.
- **Push & merge**: the
  [push gate](docs/developer/static-analysis.md#ci-and-the-push-gate) runs
  static checks, signatures, and no-`Co-authored-by`. Run
  `node_modules/.bin/agent-tool pr merge '' "$REVIEWED_SHA" "$BASE_REF"`
  directly (`bun run` drops empty args; never `gh pr merge`; see
  [merge gate policy](docs/developer/ci-merge-gate.md)).
- **Reset & report**: after returning to `main`, run
  `sh scripts/git/install-hooks.sh` so merged hooks apply; report push-gate cost
  from `bun run agent-tool runs list`.
- **Cleanup passes**: title `deslopify-refactor` PRs
  `refactor(<scope>): deslop <topic>` (or `test(<scope>): deslop <topic>`).
  After merging (once at campaign end, or after `greenfield-reset`), refresh and
  publish every changed `packages/metrics/data/` file per
  [cleanup passes](packages/metrics/README.md#cleanup-passes).
