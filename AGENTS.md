# Multi-Agent Workflow Guide

## Output capture

Run Bun tests through `bun run agent-tool bun test --log [-- args...]`, and
other finite, noisy commands, such as installs, builds, linters, package
scripts, and Git commands that run hooks, through
`bun run agent:run --label <name> -- <command> [args...]`. Each keeps complete
output in a private log, preserves the exit status, and prints a compact
receipt, with a bounded excerpt of the log on failure. Read more with
`bun run agent:logs <log-path>`, raising `--tail-lines` or `--max-bytes` as
needed, or with a targeted search. A zero exit does not rule out warnings:
inspect required warnings, timings, and artifacts before accepting a check.
Run reviews, version preparation, audits, infrastructure previews, run-group
checks, interactive tools, and servers directly so their results stay visible.
Never narrow a suite or silence warnings to reduce output.

Keep verification evidence visible: a receipt does not replace the per-run
reports in the [verification guide](docs/developer/verification.md).

## Disk space

Never stop, wait, or ask because the disk is low or full. Before each heavy
build or test suite, and whenever a command fails with `No space left on
device`, run `bun run agent-tool space --ensure 30 --apply` and continue. It
removes only regenerable caches and build output, so it needs no approval,
whatever a saved memory about deleting says; give subagents the same rule. When
it is not enough, follow the `space-cleanup` skill.

## Preflight Commands

Before pushing, run `bun tsc --build --pretty false`; after import changes, run
`bun run lint:architecture`. See the
[cheap-check guidance](docs/developer/verification.md#before-a-push).

Run the smallest command that matches the handoff risk. The
[command reference](docs/developer/verification.md#command-reference) says what
each one covers and lists the single checks:

- `bun run check:package <workspace-name> [test arguments...]`: one workspace's
  builds and tests, such as `@tearleads/api`, `app`, or
  `@tearleads/client-sdk`. Focused tests do not replace static or TypeScript
  gates.
- `bun run check:fast`: the static gates and their fixtures.
- `bun run check:affected`: `check:fast`, TypeScript, and affected Turbo tests.
- `bun run check`: `check:fast`, TypeScript, and the full Turbo test suite.
- `bun run test:rust-live-api`: the Rust and TypeScript live-API suites.

### Rebuild the SDK before trusting app or api tests

`packages/app` and `packages/api` resolve `@tearleads/client-sdk` from
`packages/client-sdk/dist`, so after editing SDK source their tests run against
the previous build. The app test preload refuses to start on a stale dist;
**`packages/api` has no such guard and passes against the old code.** Between an
SDK edit and any api test run, rebuild with
`bun run --filter='@tearleads/client-sdk' build`, or treat the result as
meaningless. Prefer `bun run check:package @tearleads/api`, which builds it.

### Declare what a Turbo task reads

A task reading anything outside its Turbo hash must declare it in its package
`turbo.json`; see [Turbo task inputs](docs/developer/verification.md#turbo-task-inputs).

### Prove a security test fails without its fix

A test written alongside a verifier change can pass for the wrong reason: an
earlier guard rejects the input, a fixture returns one shared value for what
should be distinct keys, or the assertion never reaches the branch. Before
relying on one, revert the fix, confirm the test fails, and restore it.
Reproduce a reviewer's claim the same way before repairing: a plausible
mechanism can have a consequence the code does not exhibit.

Use `bun run lint:source-shape -- --staged` before committing, and
`bun run lint:source-shape -- --range <base>..<head>` before handing off a
larger branch.

OpenAPI compatibility, protocol-model, and infrastructure checks use the
mise-pinned tools; without trusted mise configuration, set the
[explicit tool paths](docs/developer/verification.md#pinned-tools). Fetch
`origin/main` or set `OPENAPI_BASE_REF`.

After `bun install`, run `bun run --cwd packages/app-electrobun prepare:devkit`
before standalone TypeScript, Knip, or editor checks, which consume the SDK
configuration it generates. `check:fast` and `build:packages` already do this;
see [desktop setup](packages/app-electrobun/README.md).

Intentional flag-day OpenAPI breaks may temporarily list an exact oasdiff
diagnostic in `scripts/checks/openApiCompatibilityErrors.ignore`. Name each
entry's issue and removal condition in adjacent comments, and delete it as soon
as the default branch contains the new contract.

## Ownership Lanes

- `packages/api`: HTTP routes, service facades, workflow orchestration, and
  server adapters.
- `packages/api-shared`: API persistence schema, migrations, and database
  adapters, shared with `packages/api-cli` (the migration and admin CLI).
- `packages/api-client`: typed API client and request/response boundary helpers.
- `packages/client-sdk`: React-free client runtime, local persistence, sync,
  workflow facades, and public SDK exports.
- `packages/app`: React application shell, providers, stores, mini-apps, tray
  apps, and product UI.
- `packages/app-domain`: React-free headless domain layer (document definitions,
  SQLite client projections, Continuity dataset/seeding helpers, passcode
  contract, and system container definitions) below `packages/app`.
- `packages/app-web`, `packages/app-capacitor`, and `packages/app-electrobun`:
  deployment targets. Do not turn these into reusable libraries.
- `packages/core`, `packages/crypto`, `packages/diagnostics`, `packages/encoding`,
  `packages/loro`, `packages/sqlite-instance`, `packages/sqlite-worker`,
  `packages/validators`: lower-level support packages. Apps import these
  packages, never the reverse.
- `packages/openapi-types`: the OpenAPI type generator and its TypeScript 6. Only
  the generator script in `packages/validators` imports it.
- `packages/test-utils`, `packages/bob-and-alice`, and
  `packages/chaos-monkey`: test support only. Production source must not
  depend on them.
- `packages/ui`: product-neutral shared UI used by the website and app.
- `packages/windowing`: app-agnostic window state and chrome, menu and sidebar
  primitives, a mini-app launcher (windowed or routed), and a system tray. It is
  published to npm on its own, so it depends on no other workspace package; app
  behavior reaches it through slots such as
  [`ContentBoundary`](packages/windowing/docs/windows.md#slots) and the
  [routed shell](packages/windowing/docs/launcher.md#routed-shell)'s chrome props.
- `packages/website`: marketing/docs site. It may share UI, but must not import
  application implementation code.
- `packages/metrics`: the static metrics site (`metrics.tearleads.com`), built
  from committed and optional external
  [data sources](packages/metrics/README.md#data-sources); no inbound imports
  and no TypeScript imports from `packages/performance`.
- `packages/performance`: SDK/DB probes; no inbound imports or live CI runs.
- `packages/core/crates/tearleads-cli`: the standalone native Rust `tearleads`
  command line (`bun run tearleads`).

## Dependency Direction

- API routes call services; services delegate transaction orchestration to
  workflows; workflows own access-plane composition.
- App presentation goes through stores/providers instead of importing
  persistence, SQLite, blob, contact, sync, or workflow internals directly.
- App mini-apps (`packages/app/src/mini-apps`) and tray apps
  (`packages/app/src/tray-apps`) never import each other; code both need lives
  in a lower layer they share (`components/`, `stores/`, `providers/`,
  `navigation/`, `utils/`). Only the shell loads tray apps. See the
  [tray-apps README](packages/app/src/tray-apps/README.md).
- Client SDK data modules stay below client, store, and workflow facades.
- Client SDK components meet at named ports wired by the composition root and
  keep per-database or per-scope state in one `getOrCreate*` scoped singleton.
  Follow [client SDK seams](docs/developer/client-sdk/client-sdk-seams.md) and the
  `isolate-sdk-component` skill.
- `@tearleads/core`, `@tearleads/validators`, `@tearleads/diagnostics`,
  `@tearleads/encoding`, and `@tearleads/sqlite-instance` are leaf-level support
  packages.
- `@tearleads/api-shared` stays below `packages/api` and `packages/api-cli`,
  which do not import each other.
- `@tearleads/app-domain` stays React-free and below `packages/app`.
- `@tearleads/sqlite-worker` may depend on `@tearleads/sqlite-instance`, but not
  app, API, SDK, UI, or other support implementation code.
- `@tearleads/api-client` may share crypto and validator contracts, but must not
  import server, app, SDK, UI, or deployment implementation code. It publishes
  only its transport surface from its root entry; consumers import wire and
  protocol types from validators or crypto, never through it.
- Production source must not import `@tearleads/test-utils`,
  `@tearleads/bob-and-alice`, or `@tearleads/chaos-monkey`; keep shared test
  helpers in tests or documented test helper directories.
- Deployment target packages (`app-web`, `app-capacitor`, `app-electrobun`,
  `metrics`, and `website`) should consume shared packages and app facades, not
  import each other or become dependencies of reusable packages.
- Support packages must not import `packages/api`, `packages/app`,
  `packages/app-web`, `packages/app-capacitor`, `packages/app-electrobun`,
  `packages/client-sdk`, `packages/metrics`, or `packages/website`
  implementation code unless an architecture rule explicitly allows it.
- Package-private source paths stay private unless they are exported in
  `package.json` and documented as public API.

## Subsystems

A **subsystem** is a stable proper noun for a slice of the system a developer
reasons about as one unit (e.g. `Containers`, `Realtime Sync`, `Access Plane &
Keying`). Use it in PRs and review to say where a feature lives and who owns it.

Subsystems index existing paths and may span layers; one declaring a `surface`
is a boundary. The registry is `scripts/architecture/subsystems.ts` plus
[docs/subsystems.md](docs/subsystems.md), which `bun run lint:architecture`
keeps in sync with every source file and import.

The [boundary vocabulary](docs/developer/architecture-vocabulary.md) separates
lanes, layers, planes, facades, and subsystems, and reads the overloaded nouns
`workflow`, `store`, and `runtime` by package.

## Generated And Build Output

Do not edit generated or build output directly:

- `dist/`, `build/`, `.turbo/`, `.astro/`, `playwright-report/`, `test-results/`
- `tsconfig.tsbuildinfo`
- SQLite wasm artifacts produced by `packages/sqlite-instance/scripts/buildSqliteMultipleCiphers.sh`
- Generated migration output unless the task is explicitly about schema
  migration generation
- `generated/`: the OpenAPI spec and database schema references; regenerate
  them as [its README](generated/README.md) describes

## Coordination Rules

- Keep changes inside one ownership lane when possible. If a change crosses
  lanes, explain the dependency direction in the PR body.
- Prefer small source files and focused modules. New or modified files are
  checked by `scripts/checks/lintSourceShape.ts`.
- File-size, suppression, and approved barrel baselines live in
  `scripts/checks/sourceShapeBaseline.json`.
- Do not grow an over-limit file as an incidental edit. Split by behavior,
  storage concern, workflow step, or UI subcomponent. If an over-limit file
  intentionally grows, update its line/byte budget in
  `scripts/checks/sourceShapeBaseline.json` with reviewer context; when one
  shrinks, lower its budget to the new size in the same commit.
- Treat package root barrels and workflow facades as API policy. Add explicit
  named exports; new `export *` barrels must be added to the source-shape
  baseline intentionally.
- Do not add `biome-ignore`, `ts-ignore`, `ts-expect-error`, or TODO
  suppressions casually. The source-shape check tracks baseline growth.
- Reuse code before copying it. `bun run lint:duplication` fails when a
  directory's duplicated lines grow past
  `scripts/checks/duplicationBaseline.json`; record a justified rise, or a
  cleanup's drop, with `bun run lint:duplication -- --apply`; when the
  recording lowers any entry, check the branch merged with fresh `main`
  before merging, as the
  [duplication ratchet](docs/developer/static-analysis.md#duplication-ratchet)
  describes.
- In `packages/crypto/src` and `packages/client-sdk/src/data`, where sorted
  values feed hashes, never call `localeCompare` without a locale or use
  `Intl.Collator`; sort with `compareCanonicalStrings`. See
  [canonical ordering](docs/developer/static-analysis.md#canonical-ordering).
- When changing public SDK exports, update `packages/client-sdk/package.json`,
  `packages/client-sdk/src/index.ts`,
  `packages/client-sdk/src/workflows/README.md`, and
  `docs/developer/client-sdk/public-api.md` together.
- When changing dependency topology, run `bun run lint:architecture` and inspect
  `bun run report:dependencies:json` if the failure is not obvious.
- When changing production dependencies, run both `bun run lint:knip:all` and
  `bun run lint:knip:production`.
- Skill documents (the Markdown under `.claude/skills` and `.agents/skills`)
  must not contain `$0` through `$9` or `$ARGUMENTS`, braced or not; see
  [skill placeholders](docs/developer/static-analysis.md#skill-placeholders).
  Enforced by `bun run lint:skill-placeholders` in `check:fast`.

## Script And Documentation Layout

Follow the [script index](scripts/README.md) when adding or moving tooling.
Keep package-script names stable, and update callers, relative root resolution,
CI filters, tests, native build references, and Turbo inputs together. Helpers
belong beside the command group they serve; `scripts/lib` is for shared helpers.
Write tooling in TypeScript run by Bun (an executable `#!/usr/bin/env bun`
script, or `bun <path>` from its caller) or in shell. Do not add Python: no
`.py` files, no `python3 -c` one-liners or heredocs in scripts, workflows, or
documentation, and no `python3` prerequisite. `bun run lint:python-usage`, in
`check:fast` and the push gate, enforces it; see
[Python usage](docs/developer/static-analysis.md#python-usage).
Root README covers setup and normal usage. Detailed validation lives in the
[verification guide](docs/developer/verification.md), analysis policy in the
[static-analysis guide](docs/developer/static-analysis.md), and deployment
policy in the [infrastructure guide](docs/developer/infrastructure.md). Capture
and check shared screenshots with the `take-screenshots` skill. Draw
documentation SVGs by the [diagram conventions](docs/diagrams/README.md):
`bun run generate:diagrams` writes their styles from the website theme.

## App UI

Read the [UI design system](docs/ui-design-system.md) before changing how the app
looks. Two rules cover the mistakes seen most:

- **Icon-only buttons are one size**: 28px around an 18px icon in a window, 44px
  around 24px on touch. Give the button the `icon-button` class from
  `packages/ui`, with no `width`, `height`, or `padding` of its own, and draw an
  icon, never a character such as `+` or `×`. `bun run lint:icon-buttons`, in
  `check:fast` and the push gate, enforces it; see
  [icon-only buttons](docs/ui-design-system.md#icon-only-buttons).
- **`1rem` is about 13px in a window** and 16px on touch. Size controls from
  `--control-height` and `--control-icon-size`, not from `rem` or `px` literals,
  and prove a size by measuring the drawn box in both layouts in an `app-web`
  e2e spec.

## State machines

Make implicit state machines explicit when you write or change code: one closed
state type (a discriminated union, enum, or sealed type) carrying each state's
data, typed events, and one pure transition function, with effects run on
entering a state and async work tagged so only the current request can finish.
Follow the `explicit-state-machines` skill for what to convert, what to leave
alone, and how to prove behavior did not change; `agent-tool state-machines`
lists leads. Reviews flag new implicit machines. Here states are tagged
`status`, with the transition in a sibling `<name>Machine.ts` or
`<name>State.ts`; machines cluster in app providers, stores, and mini-app hooks
and in client SDK sync.

## Agent Tooling And Shipping

Shared branch, hook, validation, release, review, PR, and version helpers come
from the exact npm-pinned [`@a2f0/agent-tool`](https://github.com/a2f0/agent-tool)
dev dependency; run it with `bun run agent-tool`. Branch, commit trust, binary,
hook, push-gate, title, and required-check policy is in `agent-tool.json`. The
skills `.agent-tool-skills.json` lists are managed copies in `.agents/skills` and
`.claude/skills`. Do not edit them; change the shared skill upstream instead.
After changing the pin or `agent-tool.json`, run `bun run agents:sync`, which
also writes the [harness
permissions](docs/developer/static-analysis.md#harness-permissions), and commit
the lockfile, skills, rules, and manifests together. `bun run agents:check`,
part of `check:fast`, fails on missing, outdated, or edited managed skills or
rules. The Markdown linter skips managed skill paths; project skills follow
local rules and keep a Claude copy in `.claude/skills` and a Codex copy in
`.agents/skills`.

Shipping rules on top of the shared skills:

- **Reviewer**: prefer the other agent's CLI (Codex from Claude Code, Claude
  from Codex), then the remaining CLIs, and report any fallback.
- **Base integration**: only when GitHub reports a conflict, or when the
  [duplication ratchet](docs/developer/static-analysis.md#duplication-ratchet)
  fails on the branch merged with `main` (counts can only be recorded from
  that tree), merge the pinned base OID; never rebase or force-push. Without a
  PR, integrate and repair locally so the branch is pushed once.
- **Versions**: pull requests do not bump package versions. To release
  `@tearleads/client-sdk` or `@tearleads/windowing`, which publish when their
  version passes npm's `latest`, bump that `version` by hand as
  [package versions](docs/developer/verification.md#package-versions) describes,
  and just before merging confirm it is still newer than live `main` and npm.
- **Titles**: PR titles and squash subjects follow `commitlint.config.mts`. The
  helper checks type and length only, so also run
  `printf '%s\n' "$TITLE" | bun run agent-tool bun x commitlint -- --config commitlint.config.mts`.
  Check a new branch name with `bun run lint:branch-name <name>`. If a session
  starts on a nonconforming branch, move the work to a conforming branch before
  the first commit.
- **Push**: the pre-push
  [push gate](docs/developer/static-analysis.md#ci-and-the-push-gate) runs only
  static checks; CI runs the tests and is the authority. The gate checks
  signatures and rejects `Co-authored-by` trailers on commits not already on the
  push remote. A rewrite that only removes them needs no re-review if the tree
  and the merge base with the PR base are unchanged; re-pin the reviewed SHA to
  the rewritten head.
- **Branches**: create from the current base with
  `bun run agent-tool branch create <name> --base main --remote origin`. Push
  with `branch push <reviewed-sha> --remote origin` through
  [output capture](#output-capture); normal hooks remain mandatory.
- **Merge**: run
  `node_modules/.bin/agent-tool pr merge '' "$REVIEWED_SHA" "$BASE_REF"`
  directly, because `bun run` drops empty arguments. It requires the core
  checks in the [merge gate policy](docs/developer/ci-merge-gate.md) on the
  reviewed head, not an up-to-date branch. Never use `gh pr merge`.
- **Reset**: after returning to `main`, run `sh scripts/git/install-hooks.sh`
  so merged hook changes take effect. Inspect existing hooks before the one-time
  `--adopt` [migration](docs/developer/static-analysis.md#ci-and-the-push-gate).
- **Report** the push gate cost from its run in `bun run agent-tool runs list`.
- **Cleanup passes**: title each `deslopify-refactor` or `deslop-campaign` PR
  `refactor(<scope>): deslop <topic>` (or `test(<scope>): deslop <topic>` for
  test-suite consolidation) so the metrics site records its size change. When a
  pass's PRs have merged, record and publish them, shipping every changed
  `packages/metrics/data/` file, as
  [cleanup passes](packages/metrics/README.md#cleanup-passes) describes;
  `greenfield-reset` does the same for its scrub, and `deslop-campaign` does
  it once, after its last wave.
