---
name: deslopify-refactor
description: Behavior-preserving simplification and refactoring to remove agent-written slop, duplication, dead surface area, god-files, unnecessary wrappers, and test-fixture bloat while proving observable behavior is unchanged. Use when asked to de-slopify, simplify, reduce duplication, split oversized modules, prune dead code, or run a simplification sweep across repositories; not for converting boolean flags into state machines (explicit-state-machines), speeding up CI or tests (optimize-ci), page-load optimization (performance-pass), or greenfield contract redesigns.
---

# De-slopify Refactor

Treat every simplification as a proof obligation: the simpler program must be
observably equivalent to the original. Remove real complexity, duplication, dead
code, and misleading scaffolding, but never call a change a refactor unless
behavior preservation is established.

## Simplification bar

Prefer levers in this order:

1. **Delete**: dead code, unreachable internal branches, unused parameters,
   stale shims, redundant wrappers, and stale task-plan comments.
2. **Flatten or split**: inline one-off non-architectural indirection, collapse
   unnecessary nesting, and split oversized multi-concern files along acyclic
   seams.
3. **Extract or unify**: share a helper or factory only when callers represent
   the same concept, lifecycle, and error contract.

Never merge two code paths if the shared helper needs boolean mode flags,
caller-specific branches, or unsafe type casts (`as`) to paper over differences.
Net lines removed is a sanity check, not the goal: a shorter file that is harder
to trace or couples unrelated domains adds slop instead of removing it.

## Find candidates

Start with `agent-tool deslop` (read-only):

- `agent-tool deslop [path...] [--limit N] [--min-score N] [--include-tests] [--by-dir] [--json]`
  ranks tracked source files in the repository holding the working directory, or
  each named path's repository, by seven signals: duplicated multi-line code
  blocks (`duplicate-block`), structurally identical blocks with renamed
  identifiers/literals (`parametric-clone`), oversized files (`oversized-file`),
  long functions (`long-function`), lint/type suppression clusters
  (`suppressions`), exported pass-through wrapper cascades (`thin-wrapper`), and
  single-caller micro-files or non-index re-export shims (`micro-file`).
- Run `agent-tool deslop --by-dir --include-tests` first on any large repository
  or monorepo to see directory-level duplication hotspots, test-to-source ratios,
  and micro-file clusters before choosing slices.
- Pass `--include-tests` as a first-class phase, not an afterthought: test
  helpers, copy-pasted fixtures, and overlapping test files are often the
  largest, lowest-production-risk simplification targets in agent-built codebases.
- If the repository's pinned agent-tool lacks the command or flags, run
  `bunx --bun @a2f0/agent-tool@latest deslop`.

The scanner finds leads, not verdicts. Pair it with the repository's existing
static tools before reading by hand:

- Dead exports, files, and dependencies (`knip`, `ts-prune`, compiler unused
  checks).
- Import cycles and layer leaks (`agent-tool graph check`, `dependency-cruiser`).
- File-size, complexity, and suppression baselines when the repository keeps one.

Read [references/pathology-catalog.md](references/pathology-catalog.md) for
common simplification opportunities, scoring, and false-positive traps, and
[references/lessons.md](references/lessons.md) for cross-repository lessons from
earlier passes.

## Decide what to simplify

Simplify a candidate only when all three hold:

1. It removes real complexity, duplication, dead surface area, or misleading
   scaffolding under the simplification bar above.
2. Its equivalence boundary is explicit before editing.
3. Verification can prove observable behavior is unchanged (or pre-existing
   failures are unchanged).

Leave a candidate alone when:

- Similarity is accidental: helpers share shape but differ in rounding,
  thresholds, sort order near hashes, error-prefix classification, or key arity.
- The wrapper is an enforced architectural boundary (such as a route -> service
  -> workflow facade) or a public API contract.
- A defensive guard, `ref` mirror, memoized identity, or lint/type idiom (such
  as `Reflect.get` under `noPropertyAccessFromIndexSignature` + `useLiteralKeys`)
  prevents a real bug or satisfies a repository rule.
- Equivalence cannot be proved at reasonable cost.

See [references/pathology-catalog.md#leave-alone-and-common-traps](references/pathology-catalog.md#leave-alone-and-common-traps)
before touching hash-adjacent code, error classifiers, React hooks, or
serialization paths. Record each non-obvious candidate you leave alone and why
in the PR body (or inline comment when the trap is subtle) so future passes do
not re-propose it.

## Execute and prove equivalence

1. **Establish the baseline**: inspect `git status`, read the repository's
   `AGENTS.md` and scripts, and run the narrowest credible baseline (targeted
   tests, typecheck, lint, graph/architecture checks). Do not edit before you
   have a baseline or a documented reason one is unavailable.
2. **State the equivalence claim before editing**: in a few lines, name the
   surface, what must stay unchanged (inputs/outputs, public exports, error
   classes/messages/status codes, side effects and ordering, async/resource/React
   lifecycle, serialization, security boundaries), and how you will verify it.
3. **Edit one lever at a time**: keep changes local and mechanical. Do not mix
   simplifications with drive-by formatting, unrelated renames, or dependency
   upgrades.
4. **Prove characterization tests against `<base>`**: when existing tests do not
   cover risky behavior, add characterization tests first and run them against
   the pre-refactor file (`git show <base>:<file>` in a temporary copy, or before
   the refactor edit) to prove they lock in the original behavior rather than
   circularly testing the new code.
5. **Split discovered bugs and divergences**: close reading often surfaces real
   latent bugs (swallowed errors, unmapped status codes, stale closures) or
   accidental behavioral drift between duplicated paths. Do not smuggle a
   behavior change into a `refactor/` PR:
   - Ship a clear bug fix as its own `fix/` PR with a regression test proven to
     fail before the fix.
   - Defer an ambiguous behavioral divergence and note it in the PR body or
     tracking issue for an explicit decision.
6. **Verify after editing**: re-run the baseline checks plus targeted checks for
   the touched surface. Confirm no unexpected build-output, schema, snapshot, or
   warning changes appeared. Rebuild workspace packages (such as a client SDK's
   `dist`) before trusting downstream tests. If behavior changed unintentionally,
   revert the candidate.

## Test-suite and fixture consolidation phase

Treat `--include-tests` as a first-class simplification phase whenever a
repository has heavy test volume, high test-to-source ratios in `--by-dir`, or
large `test/helpers` directories:

1. Survey test hotspots with `agent-tool deslop --by-dir --include-tests --json`.
2. Target three high-yield, low-production-risk levers:
   - **Shared builders and harness factories**: replace repeated multi-line
     setup blocks across sibling test files (`duplicate-block` and
     `parametric-clone`) with focused, explicit fixture builders.
   - **Test-helper deduplication**: collapse parallel helper modules that build
     the same domain graph with minor parameter differences.
   - **Redundant case consolidation**: merge or delete demonstrably duplicate
     test cases that exercise the exact same path and assertions without adding
     unique coverage. Never drop security refusals, race/concurrency checks,
     boundary-value cases, or dialect/adapter integration tests.
3. Prove coverage parity: run the affected test suite before and after, verify
   the same edge cases and failure modes remain guarded, and ship cohesive test
   cleanup slices through `ship-pr`.

## Campaign and multi-wave mode

Keep individual PRs reviewable (roughly 600–1,200 changed lines or one cohesive
module/theme per PR), because mega-PRs hide subtle lifecycle and closure
regressions. When asked to materially shrink a large repository or monorepo,
increase **wave throughput** rather than PR size:

1. **Rank the full backlog first**: run `agent-tool deslop --by-dir --include-tests --json`
   alongside dead-code (`knip`) and architecture checks, and group leads into
   disjoint directory or lens slices (test helpers, high-ratio test directories,
   sibling parametric clones, over-fragmented micro-files, dead surface area).
   Order slices by `estimated net LOC removed x safety`.
2. **Partition disjoint slices per wave**: assign non-overlapping directories or
   modules to parallel workers (or run consecutive waves in one session) so
   branches do not conflict and each PR stays cohesive and fast to review.
3. **Ship every slice independently**: each slice gets its own baseline,
   equivalence claim, verification, independent `cross-agent-review`, and
   `ship-pr` merge. Do not stop after one tiny slice when the user requested a
   broad reduction — continue through planned waves until the target scope or
   high-yield backlog is exhausted.
4. **Track cumulative progress**: keep per-PR accepted/deferred records in each
   PR body and record remaining campaign slices in a tracking issue (when
   authorized) or summary report. Do not commit a running ledger file into the
   repository.

## Ship and self-improve

- Work on a `refactor/<topic>` branch (`fix/<topic>` for split bug fixes) and
  ship with [ship-pr](../ship-pr/SKILL.md), including independent
  [cross-agent-review](../cross-agent-review/SKILL.md). Independent review
  catches subtle lifecycle, closure, and contract regressions that tests miss.
- Keep PRs reviewable: target roughly 600–1,200 changed lines or one cohesive
  module or theme per PR rather than sweeping an entire package in one giant
  diff. Use multi-wave campaigns for larger reductions.
- Do not commit a running ledger file (such as `.codex/deslopify-ledger.md`)
  into the repository. Put the pass record directly in the PR body:
  - Accepted simplifications (lever, equivalence claim, files, verification, net
    LOC delta).
  - Candidates inspected and left alone or deferred, with reasons.
  - For multi-PR campaigns, track the remaining backlog in a GitHub issue via
    [open-issue](../open-issue/SKILL.md) (when explicitly requested) or in the
    campaign summary report.
- **Make the skill self-improving**:
  - When a pass uncovers a repository-specific idiom, trap, or file-budget
    constraint, record it in that repository's `AGENTS.md` or an inline comment
    beside the code.
  - When a pass learns a cross-repository trap, false positive, or scanner gap,
    send a PR to `a2f0/agent-tool` updating
    [references/lessons.md](references/lessons.md),
    [references/pathology-catalog.md](references/pathology-catalog.md), or the
    `agent-tool deslop` scanner and its tests.

## Across many repositories

A sweep across repositories follows the coordinating workspace's sweep rules
(status, sweep ledger, one delegate per repository, `ship-pr` each). Run
`agent-tool deslop --json` (or `bun run deslop --json` in a matrix workspace)
first and attach each repository's leads to its delegate brief. For a large
monorepo package, run parallel read-only surveys by lens (dead code,
duplication, oversized files, wrappers/scaffolding, test slop), then assign
disjoint directory slices with centralized verification. Repositories with no
worthwhile candidates close as `unchanged` quickly; record what was checked.

## Ownership

agent-tool (`a2f0/agent-tool`) owns this skill in `skills/deslopify-refactor/`
and the `deslop` scanner with its tests in `src/deslop/`. Repositories get it
from `agent-tool skills install --apply`; do not edit the installed copy.
Change it in `a2f0/agent-tool` by PR, and fold cross-repository lessons into
[references/lessons.md](references/lessons.md) and the scanner there.
