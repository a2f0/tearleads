---
name: explicit-state-machines
description: Convert implicit state machines into closed states and a pure transition. Use only when asked to audit/refactor state machines or review a state diff.
---

# Explicit State Machines

An implicit state machine moves through modes (`idle`, `loading`, `failed`,
`done`) via correlated booleans, nullable phase fields, scattered status writes,
or chained effects. Bugs hide in unnamed combinations (`isLoading && error`,
stale async callbacks finishing a newer request). An explicit machine uses one
closed state type carrying per-state data, typed events, and one pure
`transition(state, event)` function.

## Find candidates

Run `agent-tool state-machines [path...] [--limit N] [--min-score N] [--json]`
(read-only; use the repo's or workspace's pinned CLI). It flags toggled
lifecycle booleans and status fields written with 3+ values from 3+ sites.

Read beyond the scanner in stores, providers, hooks, workers, sync loops,
connection handlers, wizards, and resumable CLI flows for:
- `loading`/`error`/`data` held separately, nullable values paired with booleans
  or other nullables, or one nullable `error` shared by load and user actions;
- context vs. component state re-synced by effects, or "already handled" dedupe
  flags encoding "confirmed started";
- fields set and cleared together (`startedAt`, `jobId`, `abortController`);
- `useEffect` chains advancing phases, or counter/flag retry/polling loops;
- unguarded DB/API status columns or multi-variable shell/Python/Expect scripts.

## Decide what to convert

Convert a candidate only when at least one holds:
1. Two or more variables can hold a meaningless combination (`isLoading && isError`,
   `data` set while `status === "failed"`).
2. Transitions are written in multiple places with no single legal-move table.
3. A bug or missing guard follows from either (fix it in the same PR with a test
   proven to fail before the fix, and note it in the PR).

Leave it alone when:
- Flags are independent (theme toggle + sidebar toggle), there is a single
  boolean, a status is read-only (mirrored API response), it is already a closed
  discriminated union with one writer, or the module is slated for deletion.
- Status columns whose writes all live in one module using conditional updates
  (`UPDATE ... WHERE status = $from`); if writers are spread out or omit the
  from-state, enforce an `ALLOWED` table in code rather than a DB trigger.
- Monotone one-writer cleanup flags (`lockHeld`, `applying`, `committed`),
  append-only accumulators, static records with one validator, or before/after
  validation comparisons.
- Standalone effect/promise guards (`cancelled`, `mounted`), a single in-flight
  request plus one "run again" flag from one writer, or a latest-wins request
  counter (`++request` + `request === current`).
- A ref mirroring state to block double-clicks before re-render (`isSubmitting`
  + `isSubmittingRef`, written together), flags in parent vs. conditionally
  mounted child, a one-time focus-return ref, a set-once `isConfigured` flag, a
  memoized single teardown promise (`closing ??= teardown()`) with a one-way
  `closed` flag, or a boolean event payload (`interruptionEnded(shouldResume:)`).

Record every candidate left alone and why so future passes skip it.

## Convert and verify

Follow [references/patterns.md](references/patterns.md) (language recipes and
React/class details) and [references/lessons.md](references/lessons.md):

1. Write the transition table (states, per-state data, events) before coding and
   include it in the PR body.
2. Model states as a closed type (`status`-tagged TS union or repo's tag, Swift
   enum with associated values, Kotlin sealed interface, Python `Enum`/frozen
   dataclasses, Go typed constant) with no new state-machine dependency unless
   already installed.
3. Write one exhaustive pure `transition(state, event)` (`never`/`assertNever`/
   exhaustive `when`), explicitly returning `state` (or throwing in dev) for
   inapplicable events.
4. Preserve cancellation guards as request tags carried on state and events
   (never bare `status === "loading"`, which accepts `start(A) -> reset ->
   start(B) -> succeed(A)`), and keep cleaned-up effect callbacks from
   dispatching.
5. Run side effects on entering a state, not inside the reducer; see
   [references/patterns.md](references/patterns.md) for effect keying, derived
   booleans, mid-render listeners, and initial/mirrored props.
6. Test the transition table directly (legal moves, ignored events per state,
   removed impossible combinations) and keep existing behavior tests unchanged.
   Run new behavior tests against the base file (`git show <base>:<file>`) to
   prove equivalence (or that a bug regression test fails before the fix). Assert
   key order for persisted/printed JSON.

## Ship

Work on `refactor/<topic>` (`fix/<topic>` if fixing a bug) and ship via
[ship-pr](../ship-pr/SKILL.md). Respect file-count/naming budgets (ls-lint) and
keep PRs under ~600 lines (one PR per machine in large repos). List each
converted machine (file, states, events, removed combinations, bugs fixed) and
each candidate left alone in the PR body. For multi-repo sweeps, follow the
workspace's sweep rules and heavy-slot scheduling, attaching
`agent-tool state-machines --json` to each delegate brief.
