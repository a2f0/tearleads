# Client SDK Seams: Boundaries And Tests

Part of [client SDK seams](../client-sdk-seams.md).

## Subsystem surfaces

Each subsystem in
[`scripts/architecture/clientSdkSubsystems.ts`](../../../../scripts/architecture/clientSdkSubsystems.ts)
declares a `surface`, listed in
[`clientSdkSurfaces.ts`](../../../../scripts/architecture/clientSdkSurfaces.ts):
the
files other subsystems may import. It holds the subsystem's facade indexes, the
contract modules it means to share, such as types, errors, document kinds, and
its main persistence module, and the capabilities other subsystems build on,
such as keying [checkpoint](../../../glossary/sync.md#checkpoint) persistence or
[admin-signer verification](../../../security-guarantees/identity-and-policy.md#admin-signer-authorization).
SQLite Runtime and SDK Shared Utilities declare none, so any of their files may
be imported.

`bun run lint:architecture` fails when an import enters another subsystem
outside its surface, type-only imports included. Tolerated deep imports are
listed by target file in [`scripts/architecture/subsystemSurfaceBaseline.json`](../../../../scripts/architecture/subsystemSurfaceBaseline.json).
The check also fails on an entry whose import is gone, so the list only
shrinks.

- When you change code that imports through the baseline, import from the
  surface instead, or export the symbol from a facade, and delete the entry.
- Add a module to a surface only when it is a deliberate contract. Never add a
  baseline entry to land new code.
- When you move a file the baseline names, rename its entries.

## Subsystem layers

[`scripts/architecture/clientSdkLayers.ts`](../../../../scripts/architecture/clientSdkLayers.ts)
puts every client SDK subsystem in one subsystem layer, lowest first: shared
utilities, SQLite, sync coordination, and security incidents; the trust kernel;
projection contracts and container, blob, and document data; organization,
registration, and sync; then the facades and the composition root. A subsystem
layer is a rank among subsystems, not the `data → workflows → stores → sync →
client` tier the [vocabulary](../../architecture-vocabulary.md) calls a layer.
Within a subsystem layer, subsystems are ordered lowest first too.

A production file imports at runtime only from subsystems ranked below its
own, so the subsystem graph has no cycle. Type-only imports (`import type`,
all-`type` named imports, `export type … from`, and `import("…")` types) are
exempt; value, side-effect, and dynamic imports and `export … from` count.
`bun run lint:architecture` fails on any other import into a subsystem in the
same or a higher position. The back-edge baseline,
[`scripts/architecture/subsystemLayerBaseline.json`](../../../../scripts/architecture/subsystemLayerBaseline.json),
is empty, and the check fails on an entry whose import is gone.

- When new code needs a higher subsystem, move the shared contract down to a
  lower subsystem or pass a host interface. Never weaken a check.
- Never add a baseline entry to land new code, and never reorder the subsystem
  layers to make an import pass.

## Test tiers

A test loads only its own tier and the tiers below it, so a change in a higher
tier never reruns it. Shared test helpers live under
[`packages/client-sdk/test/helpers/`](../../../../packages/client-sdk/test/helpers/)
in a folder named for the highest tier they load at run time: `data/`,
`workflows/`, `stores/`, or `client/`. The helpers root holds no files
(`.ls-lint.yml`).

Four rules in
[`dependencyCruiserClientSdkRules.ts`](../../../../scripts/architecture/dependencyCruiserClientSdkRules.ts)
enforce this for the two lowest tiers, with type-only imports allowed:

- everything under `src/data/`, tests and test support included, and every
  helper in `test/helpers/data/` load only `src/data/` and
  `test/helpers/data/`;
- everything under `src/workflows/` and every helper in
  `test/helpers/workflows/` load only those and the data tier.

A helper that needs a higher tier moves to that tier's folder; a test that
needs a workflow belongs beside that workflow. Tests that still break a rule
are listed by rule in
[`scripts/architecture/clientSdkTestTierBaseline.json`](../../../../scripts/architecture/clientSdkTestTierBaseline.json).
`bun run lint:architecture` also fails on an entry that no longer breaks its
rule or no longer exists, so the list only shrinks. Never add an entry to land
new code; when you move a file the baseline names, rename or delete its entry.

## Enforcing a boundary

Client SDK dependency rules live in
[`scripts/architecture/dependencyCruiserClientSdkRules.ts`](../../../../scripts/architecture/dependencyCruiserClientSdkRules.ts).
An extracted component gets:

- a declared entry: other code imports the component's `index.ts`, not its
  internals. A whole subsystem gets this from its surface; a component inside
  one, such as
  [`engine/`](../../../../packages/client-sdk/src/engine/),
  gets its own rule. When the entry is a public workflow facade, list the
  modules the rest of the SDK may import in the surface instead, as
  [`workflows/`](../../../../packages/client-sdk/src/workflows/README.md)
  documents, rather than adding internal exports to the facade;
- no runtime imports of upper layers, with type-only imports allowed through
  `dependencyTypesNot: ["type-only"]`;
- its place in the tier order data → workflows → stores → sync → client.

Probe each new rule with a temporary violating import before relying on it.

## Making the change

- Ship one seam per pull request. Name the port in one change, move state into
  a singleton in another, and compose them in a third.
- Let the compiler drive renames, then rebuild the SDK
  (`bun run --filter='@tearleads/client-sdk' build`) and typecheck each
  dependent package directly with
  `bun run agent-tool bun x tsc -- -p packages/<name>/tsconfig.json --noEmit`.
  An incremental `tsc --build` can report success while a dependent still uses
  the old shape.
- A renamed option on an exported function is a public API change even when no
  export name changes. Call it out in the pull request.
- [Formal abstraction maps](../../../../formal/tla/README.md#abstraction-maps)
  under [`formal/tla/`](../../../../formal/tla/) name production seams, and
  `bun run lint:formal-maps` fails when a named function disappears. Update the
  map in the same change.
- Moving files means searching scripts, docs, and [`formal/`](../../../../formal/)
  for every old path, tests included. Protocol projection scripts such as
  [`scripts/protocol/checkRestartProbeProjection.ts`](../../../../scripts/protocol/checkRestartProbeProjection.ts)
  run scenario tests by path.
- When a refactor changes behavior, even only the keying, add a test that fails
  under the old behavior and confirm it fails before relying on it.

## Isolation checklist

Step-by-step sequence when extracting or untangling one SDK component:

1. **Survey before cutting.** Record size/tests, list runtime collaborators,
   runtime fields (`apiClient`, `infra.execSql`, timers, sync coordinator),
   option-bag callbacks, and process-local state (`WeakMap`/`Map`/`Set` keys —
   canonical executor
   [`resolveCanonicalExecSql`](../../../../packages/client-sdk/src/data/sqlite/sqlExec.ts),
   [`DomainScope`](../../../../packages/client-sdk/src/data/shared/domainScope.ts),
   or other). Note every implementation (production, alternate, test fake): a
   collaborator with only one implementation is a dependency, not yet a seam.
2. **Cut a port (PR 1).** Declare the interface once (`…Reader`, `…Clock`),
   replace inline signatures, lambdas, and `.bind` wrappers, let the compiler
   find callers, rebuild the SDK, and run
   `bun run agent-tool bun x tsc -- -p packages/<name>/tsconfig.json --noEmit`
   on each dependent package.
3. **Move state into a scoped singleton (PR 2).** Place one
   `getOrCreate<Name>(scope)` backed by a private `WeakMap` in the lowest layer
   that writes the state (`src/data/` for data writers), deleting old modules
   rather than leaving wrappers. If the key changes, audit re-entrant queueing
   for deadlocks and prove sharing and per-key ordering with a test that fails
   under the old keying.
4. **Compose a service and enforce the boundary (PR 3).** Put one class per
   subsystem in `workflows/<name>` whose constructor takes lifetime-fixed
   collaborators and whose methods take per-call inputs (keeping call-start
   reads and pure verifiers/encoders as functions). Add rules in
   [`dependencyCruiserClientSdkRules.ts`](../../../../scripts/architecture/dependencyCruiserClientSdkRules.ts),
   probe each rule with a temporary violation, and register new paths in
   [`scripts/architecture/subsystems.ts`](../../../../scripts/architecture/subsystems.ts).
5. **Hold back and validate.** Do not wrap single-implementation dependencies,
   replace trust-boundary fakes (`Bun.serve`) with in-memory adapters, merge
   look-alike verifier paths with different provenance, or split out a new
   workspace package without measured need (the SDK publishes to npm, so every
   new workspace dependency must publish too). Validate with focused + full SDK
   tests, SDK rebuild + affected API tests (`API_DATABASE=memory`, or
   `API_DATABASE=postgres` + `DATABASE_URL` for `*.pg.test.ts`),
   `bun run lint:architecture`, `bun run lint:source-shape -- --staged`,
   `bun run lint:formal-maps`, and `bun run check:fast`.

## Tests behind ports

- Fakes implement the port, so a test needs no HTTP server unless it tests the
  trust boundary itself.
- A shared test helper may accept plain fake functions and adapt them to ports
  itself. Tests that go through it do not change when a port does.
- Expensive signed fixtures are built once per test process and copied per
  caller with `structuredClone`. The copy drops symbol-keyed brands such as the
  [trusted-identity](../trusted-user-identity.md) brand, so rebuild those from
  the copied data.
