# Pathology Catalog

Use this catalog to identify high-value simplifications, score candidates, and
avoid false positives that introduce regressions.

## High-Confidence Candidates

| Pathology | Typical signal | Safe simplification |
| --- | --- | --- |
| Dead code and unreachable branches | Unused exports/files (`knip`), private branch unreachable by types and callers, dead SSR guards in browser-only code | Delete after verifying dynamic imports, routes, config, build scripts, reflection, and deployment entry points |
| Exact copy-paste blocks | Identical multi-line logic across files (`duplicate-block`) with matching inputs, error semantics, and side effects | Extract one shared helper once evaluation order, comparator semantics, and error messages match |
| Parametric and structural clones | Structurally identical blocks with renamed identifiers or literals (`parametric-clone`) across sibling modules, handlers, or tests | Extract a thin typed helper or data-driven spec where domain differences stay explicit parameters; never add mode flags to paper over divergence |
| Over-fragmented micro-files | Tiny production modules (`micro-file`) with only 1 relative JS/TS importer or non-index re-export shims adding import/file-count overhead without enforcing a layer boundary | Verify non-relative callers first (path aliases, workspace package imports, non-JS importers, generated/oversized files are outside the relative-import scan), then fold back into the sole caller or delete the re-export shim while respecting public exports, dependency-graph rules, and file-size budgets |
| Oversized multi-concern files | God-files (`oversized-file`, `long-function`) mixing validation, mapping, persistence, and orchestration | Split along acyclic seams: map call graph, home shared types to avoid cycles, keep public re-exports stable (and import locally if the parent still calls them), or use `Pick<Interface, ...>` part-objects for large object literals while keeping self-referencing methods in the parent |
| Non-architectural thin wrappers | Pass-through functions (`thin-wrapper`) adding no logging, metrics, error wrapping, binding, or layer boundary | Inline or remove after checking public imports, exports maps, and dependency-graph layer rules |
| Duplicate constants and config | Same literals repeated for one domain concept | Centralize when load order, tree shaking, environment overrides, and serialization stay identical |
| Test-fixture and harness slop | High test-to-source directories (`deslop --by-dir --include-tests`), copy-pasted fixture builders (`duplicate-block` / `parametric-clone`), overlapping test cases, or production fallback branches kept solely for test harnesses missing a provider | Extract focused shared test builders, collapse redundant helper modules and duplicate assertions while keeping every unique edge/security test, and fix test harnesses to provide required context explicitly |
| Stale task-plan comments and shims | Comments narrating past AI steps or obsolete compatibility aliases no longer referenced | Delete stale narration and dead shims while preserving rationale comments explaining non-obvious invariants |

## Medium-Risk Candidates

| Pathology | Risk | Guardrail |
| --- | --- | --- |
| Over-defensive branches | "Impossible" inputs may belong to a public or wire contract | Remove only in internal code or after proving every caller and documented contract excludes the case |
| Over-parameterized helpers | Optional knobs may serve hidden callers, tests, or generated code | Collapse only after auditing all callers, configs, tests, and external API boundaries |
| Blanket `try/catch` and string error matching | Catch blocks may normalize errors, metrics, retries, or cleanup; string classifiers may drive HTTP status or retry paths | Preserve thrown classes, messages, and side effects exactly; if a blanket catch hides real bugs (e.g., mapping every failure to 409), split the fix into a `fix/` PR |
| Parallel `v1`/`v2` or legacy files | Old-looking entry point may still be wired in CI, manifests, or deployment config | Verify imports, routes, package exports, build configs, and deployment manifests before deleting |
| Shallow happy-path tests | Existing suite passes even when edge behavior changes | Add characterization tests and prove them against `<base>` before simplifying |

## High-Risk Boundaries

Avoid simplifying these unless characterization coverage is strong and the
payoff clearly justifies the risk:

- Auth, authorization, permission checks, session handling, and secret handling
- Input validation, escaping, sanitization, and file/network/path boundaries
- Crypto, hashing, canonical ordering, signatures, tokens, and random IDs
- Transactions, savepoints, migrations, locking, concurrency, retries, and idempotency
- Async cancellation, streams, subscriptions, and resource cleanup lifecycles
- React hook order, effect dependencies, memoized identity, and controlled state
- External serialization formats, wire protocols, caches, databases, and snapshots

## Leave Alone and Common Traps

Skip these—each looks like slop on the surface but causes real regressions when
merged or removed naively:

- **Canonical ordering and hash traps**: two `uniqueSortedStrings` helpers where
  one sorts by codepoint (`<` / `>`) for a manifest or content hash and another
  uses `localeCompare`. Unifying them onto `localeCompare` silently changes
  committed hashes.
- **Error-message and prefix classifiers**: two nearly identical helpers whose
  thrown error text feeds a downstream retry or HTTP-status classifier (for
  example, matching an error prefix to trigger stale-key retry). Changing the
  message silently breaks recovery.
- **React identity and render-loop traps**:
  - Removing a `useRef` mirror (`setCallbackRef`) when callers pass unstable
    inline setters triggers infinite render loops.
  - Moving a comparator or default object inside a hook/render body when
    downstream effects key on it re-fires registration every render.
  - Adding a runtime/source handle to effect dependencies without also scoping
    stored state by that handle still serves stale in-flight state across
    switches.
  - Factory/override helpers that close over creation-time state instead of
    reading from the current receiver serve stale values.
- **Enforced architectural layers**: pass-through services (`route -> service ->
  workflow`) look like thin wrapper cascades but exist to satisfy dependency
  direction rules. Check architecture config before flattening.
- **Type-system and linter idioms**:
  - Hand-rolled `Reflect.get(record, "key")` helpers exist where
    `noPropertyAccessFromIndexSignature` collides with `useLiteralKeys`.
  - Generic `Object.fromEntries` builders often force `as` casts that fail
    production type-assertion bans; per-type literals or callbacks stay type-safe.
  - Under `exactOptionalPropertyTypes`, forwarding `{ prop: input.prop }` is not
    equivalent to omitting `prop` when `undefined`.
  - Spreading a class instance (`{ ...instance }`) silently drops prototype
    methods and getters.
  - Extracting helper files into a directory at its `ls-lint` file-count cap
    fails lint; check directory budgets first.
- **Accidental resemblance**: helpers with different rounding or truncation
  thresholds (`formatByteLength` vs `formatByteSize`, `compactId` vs
  `compactFingerprint`), or structurally similar keys with different arity (a
  4-part local sort key vs a 3-part deduplication key).
- **Implicit state machines disguised as flag clutter**: when a file has tangled
  lifecycle booleans or scattered status writes, handle it with
  [explicit-state-machines](../../explicit-state-machines/SKILL.md) rather than
  ad-hoc boolean folding.

## Candidate Scoring

Score leads before editing to pick order:

```text
value:      1 low, 2 medium, 3 high   (real complexity/duplication removed)
confidence: 1 weak, 2 plausible, 3 proven
risk:       1 low, 2 medium, 3 high

take first: value + confidence >= 5 and risk <= 2
defer:      confidence < 2 or risk == 3
reject:     value == 1 and risk >= 2, or requires flags/casts to unify
```

Scoring is a forcing function, not a substitute for judgment: a small, obvious
deletion with airtight proof is worth taking; a large deletion with unclear
contract boundaries should be deferred or rejected.
