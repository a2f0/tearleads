---
name: deslop-campaign
description: Run a multi-wave, high-throughput codebase simplification and test-suite consolidation campaign across Tearleads while preserving observable behavior and per-PR review quality. Use when asked to shrink the Tearleads codebase substantially across multiple slices or waves; use deslopify-refactor for a single focused cleanup slice.
---

# De-slopify Campaign

Tearleads-specific playbook layered on top of
[deslopify-refactor](../deslopify-refactor/SKILL.md#campaign-and-multi-wave-mode)
(and its test-suite consolidation phase) to coordinate multi-wave codebase
reduction across this monorepo while keeping every PR reviewable (roughly
600–1,200 changed lines) and shipped through [ship-pr](../ship-pr/SKILL.md).

## 1. Survey Tearleads hotspots

Run read-only discovery before editing:

```sh
bun run agent-tool deslop --by-dir --include-tests --limit 40
bun run agent-tool deslop --by-dir --include-tests --json
bun run lint:knip:production
```

Cross-check [sourceShapeBaseline.json](../../../scripts/checks/sourceShapeBaseline.json)
and [codebaseLines.json](../../../packages/metrics/data/codebaseLines.json).
Rank disjoint slices by `estimated net LOC removed x safety` across Tearleads'
highest-yield targets:

1. **Test-suite and fixture consolidation (highest yield, lowest production
   risk):** `packages/api/test/helpers`, `packages/api/src/routes/documents`,
   `packages/api/src/routes/containers`, `packages/api/src/routes/organizations`,
   `packages/api/src/routes/principals`, `packages/api-client/src`,
   `packages/client-sdk/test/helpers`, `packages/app/src/shell/pane/tests`.
   Unify repeated fixture builders (`duplicate-block` and `parametric-clone`)
   and merge demonstrably redundant test cases while keeping every unique
   security refusal, race/concurrency, boundary-value, and real-adapter check.
2. **Parametric sibling clones in production code:** container vs. document
   verification, sibling `packages/app/src/document-types/*` and
   `packages/app/src/mini-apps/*`, `packages/validators/src/operation`,
   `packages/api/src/workflows/billing`, and `packages/client-sdk` SQL/query
   layers.
3. **Micro-files, shims, and dead exports (`micro-file`, `thin-wrapper`, Knip):**
   fold single-caller helpers and delete dead exports/shims without crossing
   `lint:architecture` boundaries or exceeding `sourceShapeBaseline.json` limits.
4. **Orphaned provider controls, unreachable runtime states, and phantom
   fallbacks:** inspect `*ContextValue` interfaces under
   `packages/app/src/providers/` and client storage/lifecycle hooks for methods
   with zero production callers (only tests or internal-only helpers), duplicate
   alias callbacks, unreachable runtime states whose trigger UI was removed (and
   recovery buttons or waiter guards that only exist for them), and pre-identity
   or pre-org fallback database/cache paths that no production flow opens. Knip
   misses fields on a used context object or methods exercised only by unit
   tests, so verify production callers explicitly (`rg` excluding `*.test.*`).

## 2. Partition waves by Tearleads ownership lanes

- Confirm the target scope and wave count with the user before starting a
  multi-wave merge train.
- Partition each wave into 2–4 non-overlapping slices aligned with
  [AGENTS.md ownership lanes](../../../AGENTS.md#ownership-lanes) (roughly
  600–1,200 changed lines per PR, ~1,200–4,800 lines across a wave) so parallel
  workers or consecutive PRs never collide.
- Keep high-risk boundaries (crypto, canonical ordering, error-prefix retry
  classifiers, React hook identity, wire serialization) covered by
  characterization tests proven against the base revision before refactoring.

## 3. Tearleads verification and shipping rules per slice

For every slice in the active wave, follow `deslopify-refactor` proof rules plus
Tearleads' local checks:

1. **Rebuild SDK dist before trusting downstream tests:** after editing
   `packages/client-sdk`, run `bun run --filter='@tearleads/client-sdk' build`
   (or `bun run check:package @tearleads/api`) before running API or app tests.
2. **Pre-push validation:** run targeted workspace tests through
   `bun run agent-tool bun test --log` or `bun run check:package <workspace>`,
   `bun tsc --build --pretty false`, `bun run lint:architecture` after import or
   file changes, `bun run lint:source-shape -- --staged` (lowering
   `sourceShapeBaseline.json` budgets whenever a baselined file shrinks), and
   `bun run lint:knip:production` after removing exports or dependencies.
3. **Title PRs for metrics tracking:** use `refactor(<scope>): deslop <topic>`
   for production cleanup and `test(<scope>): deslop <topic>` for test-suite
   consolidation so `bun run metrics:lines` records them in step 4. Complete
   independent [cross-agent-review](../cross-agent-review/SKILL.md) and merge
   via [ship-pr](../ship-pr/SKILL.md).

## 4. Record metrics and advance waves

After a wave's PRs merge to `main`:

1. Update `main` and record the wave's passes with agent and effort attribution:

   ```sh
   bun run metrics:lines --pr <n1> --pr <n2> --agent "<agent>" --effort "<effort>"
   ```

2. Ship `packages/metrics/data/codebaseLines.json` (with `apiSurface.json`,
   which the same command refreshes) as
   `chore(metrics): record cleanup passes` via `ship-pr`, and publish the
   metrics site per [cleanup passes](../../../packages/metrics/README.md#cleanup-passes)
   when deployment is in scope.
3. Re-run `bun run agent-tool deslop --by-dir --include-tests` on updated `main`
   to verify hotspot reduction, then proceed to the next approved wave.
