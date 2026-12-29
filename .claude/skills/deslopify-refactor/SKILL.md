---
name: deslopify-refactor
description: Behavior-preserving simplification to remove duplication, dead code, oversized modules, wrappers, and test bloat with equivalence proof.
---

# De-slopify Refactor

Every simplification is a proof obligation: observable behavior must stay
unchanged. Remove real complexity, duplication, dead code, and misleading
scaffolding; never call a behavior change a refactor.

## Simplification bar

Prefer levers in order:
1. **Delete**: dead code, unreachable branches, unused parameters, stale shims,
   redundant wrappers, stale plan comments.
2. **Flatten or split**: inline one-off non-architectural indirection, reduce
   nesting, split multi-concern god-files along acyclic seams.
3. **Extract or unify**: share a helper/factory only when callers share concept,
   lifecycle, and error contract.

Never merge paths with boolean mode flags, caller-specific branches, or unsafe
`as` casts. Fewer lines that obscure control flow or couple domains add slop.

## Find candidates

Start read-only with `agent-tool deslop` (use the repo's or workspace's pinned
CLI; never `@latest`):
- Run `agent-tool deslop --by-dir --include-tests` first on large repos to spot
  directory duplication hotspots, test-to-source ratios, and micro-file clusters.
- Use `agent-tool deslop [path...] [--limit N] [--min-score N] [--include-tests]
  [--json]` for file-level leads (`duplicate-block`, `parametric-clone`,
  `oversized-file`, `long-function`, `suppressions`, `thin-wrapper`, `micro-file`).
- Where a repo commits a duplication ratchet (`agent-tool deslop --baseline
  <file>`), lowering baseline directory counts is the measurable result.

Pair leads with dead-code (`knip`, compiler unused checks) and graph tools
(`agent-tool graph check`, `dependency-cruiser`). Read
[references/pathology-catalog.md](references/pathology-catalog.md) and
[references/lessons.md](references/lessons.md) before editing.

## Decide what to simplify

Simplify only when the lever removes real complexity, the equivalence boundary
is explicit upfront, and checks prove behavior is unchanged. Leave alone when:
- Similarity is accidental (differing rounding, thresholds, hash-adjacent sort
  order, error prefixes, or key arity).
- A wrapper is an architectural boundary or public API contract.
- A guard, ref mirror, memoized identity, or lint/type idiom (`Reflect.get`
  under `noPropertyAccessFromIndexSignature`) prevents a real bug or satisfies a
  repo rule.
- Equivalence cannot be proved at reasonable cost.

Check [leave-alone traps](references/pathology-catalog.md#leave-alone-and-common-traps)
before touching hash-adjacent code, error classifiers, React hooks, or
serialization, and note non-obvious candidates left alone in the PR body.

## Execute and prove equivalence

1. **Baseline**: check `git status`, read `AGENTS.md`, and run the narrowest
   credible baseline (targeted tests, typecheck, lint, graph checks).
2. **State equivalence claim**: name the surface, invariants (I/O, exports,
   errors/status codes, side-effect order, async/React lifecycles, serialization,
   security boundaries), and verification method.
3. **Edit one lever at a time**: keep changes mechanical; no drive-by formatting,
   unrelated renames, or dependency bumps.
4. **Prove characterization tests against `<base>`**: run new tests against the
   pre-refactor file (`git show <base>:<file>`) so they lock in original behavior.
5. **Split discovered bugs/divergences**: ship clear bug fixes as separate
   `fix/` PRs with a failing-before regression test; defer ambiguous divergences
   in the PR body or an issue.
6. **Verify & ratchet**: rerun baseline + targeted checks, rebuild workspace
   packages (`dist`) before trusting downstream tests, and update any duplication
   ratchet with `agent-tool deslop --baseline <file> --apply`.

## Test-suite and fixture consolidation

Treat `--include-tests` as a first-class phase when `--by-dir` shows high test
volume or helper duplication: extract shared fixture builders, collapse parallel
test helpers, and merge demonstrably duplicate cases (never dropping security
refusals, race/concurrency checks, boundary cases, or adapter tests). Whenever
deleting or merging test cases, prove coverage parity (case mapping, lcov diff
against base, and mutation-checking merged security guards) per
[references/campaigns.md](references/campaigns.md).

## Ship and multi-wave campaigns

- Work on `refactor/<topic>` (`fix/<topic>` for split bugs), keep PRs ~600–1,200
  lines or one cohesive theme, and ship via [ship-pr](../ship-pr/SKILL.md) with
  independent [cross-agent-review](../cross-agent-review/SKILL.md).
- Never commit a running ledger file; put accepted simplifications (lever,
  equivalence claim, verification, net LOC) and deferred/left-alone candidates
  in the PR body. Use `agent-tool issue open` only when explicitly requested.
- For large monorepo waves or multi-repo sweeps, follow
  [references/campaigns.md](references/campaigns.md).
- Fold repo-specific idioms into that repo's `AGENTS.md`/comments and
  cross-repo lessons into `a2f0/agent-tool`'s
  [references/lessons.md](references/lessons.md) or scanner.
