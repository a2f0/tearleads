---
name: deslop-campaign
description: Run a multi-wave Tearleads campaign that cuts duplicated code in its densest directories (test fixtures, sibling clones, dead surface) and records each gain in the duplication ratchet, while preserving observable behavior and per-PR review quality. Use when asked to de-duplicate or shrink Tearleads across multiple slices or waves; use deslopify-refactor for a single focused cleanup slice.
---

# De-slopify Campaign

Tearleads-specific playbook layered on top of
[deslopify-refactor](../deslopify-refactor/SKILL.md#campaign-and-multi-wave-mode)
and its test-suite consolidation phase. It coordinates waves of cleanup across
this monorepo while keeping every PR reviewable (roughly 600–1,200 changed
lines) and shipped through [ship-pr](../ship-pr/SKILL.md).

## Goal: less duplication where it is densest

A campaign cannot shrink Tearleads overall. From 2026-11-24 to 2026-12-01 the
day rows of
[codebaseLines.json](../../../packages/metrics/data/codebaseLines.json) grew
by about 128k source and 133k test lines, about 1,500 lines an hour. The four
deslop PRs merged on 2026-12-01 and 2026-12-02 (#3535, #3536, #3539, #3563)
removed 268 lines net, about ten minutes of that growth. What a
campaign can deliver is fewer duplicated lines in the hottest directories,
which makes them cheaper to change and faster to test. The
[duplication ratchet](../../../docs/developer/static-analysis.md#duplication-ratchet)
keeps them that way: each slice records its lower counts, and no later change
can raise them without a reviewed baseline edit.

Measure the campaign by the `dup` column of the hotspots it targets and the
baseline entries it lowers. Net lines removed is a sanity check, not the goal.

## 1. Survey at the start of every wave

Each merged slice reorders the hotspots, so survey again before planning a
wave, from an updated `main`:

```sh
bun run agent-tool deslop --by-dir --include-tests --limit 40
bun run agent-tool deslop --by-dir --include-tests --json
bun run lint:knip:production
```

Cross-check the largest entries in
[duplicationBaseline.json](../../../scripts/checks/duplicationBaseline.json)
and the file budgets in
[sourceShapeBaseline.json](../../../scripts/checks/sourceShapeBaseline.json).
Rank disjoint slices by `duplicated lines removed x safety`, reading the `dup`
column (exact duplicate blocks plus parametric clones), and prefer slices whose
directories are recorded in the baseline: their gain is the one the ratchet
keeps.

The levers, highest yield first. The directories are examples from the
2026-12-11 survey, with their `dup` counts then; take the plan from the
current survey, not from this list.

1. **Test-suite and fixture consolidation:** unify repeated fixture builders
   (`duplicate-block` and `parametric-clone`) and merge demonstrably redundant
   test cases, keeping every unique security refusal, race or concurrency,
   boundary-value, and real-adapter check. The production risk is low, but
   the heaviest duplication guards keying and access (rotation, rekey, revoke,
   KEK log, policy authority, writer projection), so a dropped case is a
   security regression: prove each slice as in
   [step 4](#4-prove-each-slice). Examples: `packages/api/test/helpers`
   (2,502), `packages/api/src/routes/{containers,documents,organizations}`
   (3,890, 3,671, 2,022), `packages/api-client/src` (2,687), and
   `packages/app/src/shell/pane/tests` (2,176).
2. **Parametric sibling clones in production code:** container and document
   verification, sibling `packages/app/src/document-types/*` and
   `packages/app/src/mini-apps/*`, and the `packages/client-sdk` SQL and
   query layers. Examples: `packages/api/src/workflows/billing` (3,539),
   `packages/validators/src/operation` (3,172),
   `packages/client-sdk/src/workflows/documents/sync` (2,778),
   `packages/client-sdk/src/stores/documents/documentStore/sync` (2,644), and
   `packages/app/src/stores/explorer` (2,355). The Rust crates now lead the
   ranking (`packages/core/crates/tearleads-engine/src` at 4,957,
   `tearleads-client/src/repos` at 2,914); a Rust slice also passes
   `bun run --cwd packages/core lint:rust` and its crates' `cargo test`.
3. **Micro-files, shims, and dead exports (`micro-file`, `thin-wrapper`,
   Knip):** fold single-caller helpers and delete dead exports and shims
   without crossing `lint:architecture` boundaries or exceeding source-shape
   budgets.
4. **Orphaned provider controls, unreachable runtime states, and phantom
   fallbacks:** inspect `*ContextValue` interfaces under
   `packages/app/src/providers/` and client storage or lifecycle hooks for
   methods with no production caller, duplicate alias callbacks, runtime
   states whose trigger UI was removed (with the recovery buttons or waiter
   guards that only exist for them), and pre-identity or pre-org fallback
   database or cache paths that no production flow opens. Knip misses fields
   of a used context object and methods only unit tests call, so find
   production callers explicitly (`rg` excluding `*.test.*`).

## 2. Plan waves

- Confirm the target scope and wave count with the user before starting a
  multi-wave merge train.
- Run the first wave serially: ship one slice end to end before fanning out.
  It calibrates what a slice costs here (an independent review, then CI, whose
  median run is about 19 minutes) and shows whether the ratchet and coverage
  proof fit the slice size.
- Partition each later wave into 2–4 non-overlapping slices aligned with
  [AGENTS.md ownership lanes](../../../AGENTS.md#ownership-lanes), roughly
  600–1,200 changed lines per PR.
- Keep high-risk boundaries (crypto, canonical ordering, error-prefix retry
  classifiers, React hook identity, wire serialization) covered by
  characterization tests proven against the base revision before refactoring.

## 3. Run parallel workers in standalone clones

Do not give workers `isolation: "worktree"`: an agent worktree nested inside
this checkout breaks Biome, which picks up the nested `biome.jsonc`. Give each
slice its own standalone clone (`~/github/tearleads-deslop<wave>-<slice>`),
installed and built once, as `full-optimization`
[runs its implementers](../full-optimization/SKILL.md#phase-3-execute-each-slice-iterate--ship).
Adapt its [implementer brief](../full-optimization/references/implementer-brief.md)
into one shared brief for the wave: workers deliver a local, unpushed branch
and a report, and never push, open a PR, or touch GitHub state.

The orchestrator owns everything shared:

- **Pushes, one at a time.** Each push runs the push gate (Knip, Biome, the
  duplication ratchet, and the other static steps in `agent-tool.json`);
  concurrent gates on one machine contend for it.
- **CI watching.** Workers stall on their own monitors, so the orchestrator
  waits on each PR's checks and sends failures back to the worker that wrote
  the code.
- **The merge queue.** Each PR still gets its own independent review and CI
  run, so merges stay serial however parallel the work was.
- **Baseline conflicts.** Slices all edit
  [duplicationBaseline.json](../../../scripts/checks/duplicationBaseline.json)
  and often
  [sourceShapeBaseline.json](../../../scripts/checks/sourceShapeBaseline.json).
  When GitHub reports a conflict, merge the pinned base, take the base's side
  of the duplication baseline (`git checkout --theirs -- <file>`), and run
  `bun run lint:duplication -- --apply` on the merged tree instead of merging
  its entries by hand. Starting from the base's entries, the recording reports
  the slice's own rises; give the reason for each.

## 4. Prove each slice

Follow `deslopify-refactor`'s proof rules and the
[AGENTS.md preflight](../../../AGENTS.md#preflight-commands): SDK rebuilds
before trusting API or app tests, `bun tsc --build --pretty false`,
`bun run lint:architecture` after import changes, both
`lint:knip:all` and `lint:knip:production` when production dependencies
change, and lowered `sourceShapeBaseline.json` budgets for files that shrank.
A campaign slice adds:

1. **Record the ratchet.** Run `bun run lint:duplication -- --apply` and
   commit the lowered baseline with the slice. In the PR body, give the `dup`
   count of each targeted directory before and after. Any entry the recording
   raised needs its reason there too. A lowered entry can be overrun by a
   concurrent merge, so just before merging, check the branch merged with a
   freshly fetched `main` as the
   [ratchet's race note](../../../docs/developer/static-analysis.md#duplication-ratchet)
   shows, and integrate and record again if it fails.
2. **Prove a test consolidation kept coverage.** A deleted test fails by not
   running, so a passing suite proves nothing here. For a slice that deletes
   or merges test cases:
   - **Map each case:** a PR-body table listing every deleted or merged case
     beside the test that now covers its inputs and assertions.
   - **Compare coverage:** keep test consolidation out of slices that edit
     production files, so line numbers stay comparable. From the workspace
     whose tests changed, run the slice's test files at its merge base
     (`git merge-base <branch> origin/main`, so only the slice differs) and
     at the branch head, with the slice committed, writing lcov to a scratch
     directory outside the checkout:

     ```sh
     git checkout --detach "$(git merge-base <branch> origin/main)"
     (cd packages/api && API_DATABASE=memory bun test <directories> \
       --timeout=15000 --coverage --coverage-reporter=lcov \
       --coverage-dir=<scratch>/base)
     git checkout <branch>
     (cd packages/api && API_DATABASE=memory bun test <directories> \
       --timeout=15000 --coverage --coverage-reporter=lcov \
       --coverage-dir=<scratch>/branch)
     ```

     `API_DATABASE=memory` and `--timeout=15000` come from `packages/api`'s
     `test` script, since coverage slows tests and a timeout on one side only
     would show as lost coverage; for another workspace, copy its `test`
     script's variables and timeout. Build the SDK once before both runs when
     the tests are API or app tests. Pass the directories that hold the
     slice's tests, such as `src/routes/documents`, so both runs select every
     test there even though the branch deleted some files. Bun leaves
     `*.test.ts` files out of its lcov (checked with the pinned Bun 1.4.3), so
     the comparison shows source and helper lines only. Copy each `lcov.info` to
     `base.lcov` and `branch.lcov`, list the lines that stopped running with
     the
     [deslopify-refactor recipe](../deslopify-refactor/SKILL.md#test-suite-and-fixture-consolidation-phase),
     and put the result in the PR body. Expect no production file in it; lines
     in a merged test helper are expected. Bun writes line and function
     coverage but no branch records, so say that the comparison covers lines
     only.
   - **Break each merged security assertion:** for every consolidated refusal,
     access, keying, or signature check, remove or invert the guard it covers,
     show the consolidated test failing, and restore the guard, as AGENTS.md
     requires for security tests.
3. **Title the PR for metrics.** Use `refactor(<scope>): deslop <topic>` for
   production cleanup and `test(<scope>): deslop <topic>` for test-suite
   consolidation, so `bun run metrics:lines` records the pass. Complete an
   independent [cross-agent-review](../cross-agent-review/SKILL.md) and merge
   through [ship-pr](../ship-pr/SKILL.md).

## 5. Record metrics once, at the end

Do not ship a metrics PR after every wave. Each costs a full review and CI
run, and it conflicts with `full-optimization` epoch PRs, which regenerate
the same `codebaseLines.json`. Record the whole campaign once, after its last
PR merges (or every few waves in a long campaign), as
[cleanup passes](../../../packages/metrics/README.md#cleanup-passes)
describes, with one `--pr` for each pass:

```sh
bun run metrics:lines --pr <n1> --pr <n2> --agent "<agent>" --effort "<effort>"
```

Generate the data from the fetched `origin/main`, never from a branch that
merged it, regenerate it there on a conflict, and then ship it and publish
the site, all as
[cleanup passes](../../../packages/metrics/README.md#cleanup-passes) explains.

Then survey once more and report each targeted directory's `dup` count at the
start and end of the campaign, and its baseline entry.
