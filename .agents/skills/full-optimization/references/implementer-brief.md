# Implementer Brief

The shared brief for the implementer agents of a `full-optimization` pass.
Copy it to the pass's scratch directory, fill the two placeholders (`<SHA>`,
the pass's base revision, and `<AUDIT_DIR>`, the audit directory), and point
every implementer's prompt at the copy. Each prompt then adds only its
clone, its branch name, its slice (proposal ids, the audit reports to read,
the order to attempt them, the proof expected), and the files other
implementers hold.

## Shared brief

You implement one slice of audited efficiency proposals in your own clone of
a2f0/tearleads. An orchestrator session measures, reviews, and ships your
branch; you never push, open a PR, or touch GitHub state.

## Where you work

- Your clone is named in your prompt (`~/github/tearleads-epoch<N>-<x>`). It is
  installed and built at `<SHA>`. Work only there. Never touch
  `~/github/tearleads`, `~/github/tearleads<N>`, or another agent's clone.
- First: `git fetch origin main`, then create your branch as your prompt
  says (from `origin/main`, or stacked on an earlier slice's local branch in
  the same clone). The pre-commit hook lints the branch name, so use the
  conforming name your prompt gives (`perf/<slug>`); `agent/...` is refused.
  If `origin/main` moved since the clone was last built, run
  `mise exec -- bun install --frozen-lockfile` and `bun run build:runtime`
  again before trusting anything.
- Read the repository's `AGENTS.md` first and follow it. It overrides habits.

## What you deliver

- A local, unpushed branch with **one signed commit per proposal** (or per
  tightly coupled group), each a conventional commit whose header is at most
  50 characters (`perf(api): batch writer projection reads`). No
  `Co-authored-by` trailers, no AI attribution anywhere. Let the commit hooks
  run; never pass `--no-verify`.
- Your final message is a report for the orchestrator (not for an end user):
  the branch name and each commit SHA with its proposal id; for each proposal
  the measured before and after (statement counts, requests, bytes, from a
  test, a canary, or a probe, with the command); every test you added and the
  proof it fails without the change; canary ceilings and statement budgets
  you lowered; docs, OpenAPI, schema reference, and formal models you
  updated; what you left out and why; open risks a reviewer should look at
  first. If you stop early, say exactly what remains.

## Rules that decide what ships

1. **Behavior and guarantees are preserved.** Everything in
   `docs/security-guarantees/`, `docs/protocol-specification/`, and
   `docs/limits-hard.md` stays. Verification reads of signed artifacts,
   commit guards, lock order, anti-rollback checkpoints, and the no-brick
   rule (a client never refuses data an honest server can produce; no device
   depends on another device's cache) stay. Before proposing any new client
   refusal, check it against no-brick.
2. **Leave out the reduction whose argument does not close.** The audit
   report marks what was only traced or estimated and names the conditions it
   did not verify. Verify each premise in the code first. If a safety
   condition does not hold, or you cannot state why the saving is safe, drop
   that part and say so in your report. A dropped proposal with its reason is
   a good result; a guarantee nobody can state is not worth a count.
3. **A reuse that widens a select moves work.** When you reuse a row, name the
   columns each reader needs, and do not widen a hot read.
4. **Greenfield.** No compatibility shims, dual reads, or rollout flags.
   Migrations under `packages/api-shared/drizzle/` stay append-only
   (`bun run lint:api-migrations`). Prefer additive OpenAPI changes (a new
   optional field). If a change needs a breaking OpenAPI entry in
   `scripts/checks/openApiCompatibilityErrors.ignore`, stop and report it
   rather than adding one.
5. **Prove tests bite.** Any test added for a fix or a guard must be shown to
   fail with the change reverted (`git stash` the source, run, `git stash
   pop`; never `git checkout --` uncommitted work).
6. **Ratchet what you lower.** When a request count or statement count drops,
   lower the canary ceiling, the statement-budget test, and
   `docs/sync/request-budgets.md` in the same commit. Lower a request ceiling
   only to the highest count seen across at least ten runs of that canary
   file, and keep documented race headroom (a request a comment names for an
   ordering stays even if no run took it).
7. **Keep the docs with the code**: protocol or schema changes update the
   TLA+ models and abstraction maps (`formal/tla/`, `bun run
   lint:formal-maps`), the protocol and sync docs, the schema reference
   (`bun run generate:database-reference` after any schema or schema-comment
   edit), and regenerate OpenAPI through the repository's script. New source
   files under API, SDK, or app are registered in
   `scripts/architecture/subsystems.ts`. Files stay within `lint:source-shape`
   budgets (500 lines / 20 KB default, 25 KB for production `.rs`, 800 lines /
   36 KB for Rust tests; `bun run lint:source-shape -- --staged`).
8. **State machines** are explicit (see AGENTS.md) when you add or change one.

## Validation before you report

- Rebuild the SDK after any SDK edit, before any API or app test:
  `bun run --filter='@tearleads/client-sdk' build`.
- `bun run check:package <workspace>` for each workspace you touched (run
  noisy commands through `bun run agent:run --label <name> -- <command>`).
- `bun tsc --build --pretty false`, `bun run lint:architecture`,
  `bun run check:fast`, and both `bun run lint:knip:all` and
  `bun run lint:knip:production` when exports or dependencies changed.
- `bun run test:postgres-concurrency` whenever API transactions, locks,
  triggers, or isolation-sensitive reads changed, with `DATABASE_URL` set to
  `postgres://$USER@localhost:5432/tearleads_concurrency_test`
  (the lane's default URL names no user and four routing tests fail on it).
  It uses one shared local database: take the lock first with
  `mkdir <AUDIT_DIR>/pgconc.lock` (wait and retry
  while it exists) and `rmdir` it afterwards, always.
- Measure with single canaries (`bun run perf:canaries --canary <name>
  --statements --param-hash --client-statements --payload-audit`), statement
  budget tests, or a probe. **Never run `bun run perf:sweep`** (it drops the
  shared probe databases the orchestrator measures with) and never use the
  database names `tearleads_*_probe`. A probe that needs PostgreSQL gets its
  own database: `createdb tearleads_e<N><x>_<name>` and
  `DATABASE_URL="postgres://$USER@localhost:5432/tearleads_e<N><x>_<name>"`,
  dropped when you finish.
- Other agents are building and testing on this machine at the same time.
  A run that fails only on timeouts is load: rerun the failing file alone
  before believing it. Timing numbers from your runs are not evidence; counts
  and bytes are.
- If a tool pinned by the repository misbehaves, use the pinned runtime:
  `mise exec -- bun ...`.

## Evidence you start from

- Audit directory: `<AUDIT_DIR>`
  - `baseline.md`: what was measured, where, and the drift since Epoch 4.
  - `measurements/`: canary, scenario, and probe reports with statement and
    payload captures (read with jq or small scripts; never print a capture).
  - `protocol/<slice>/report.md` and `database/<slice>/report.md`: the
    auditors' reports, with their scratch evidence beside them. Paths inside
    them point at the audit clone; the
    same relative paths exist in your clone.
- Decisions already made: the logs under `packages/performance/decisions/`
  in the repository. A declined entry stays declined unless
  you answer the constraint it names.

Do not spawn agents. Do not edit `packages/performance/results/`,
`packages/performance/decisions/`, the skills under `.claude/skills` or
`.agents/skills`, or `packages/metrics/data/`: the orchestrator owns those.
