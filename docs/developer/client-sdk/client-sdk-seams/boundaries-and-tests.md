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

### Table ownership

Each SQLite table belongs to one subsystem, checked by
[`scripts/architecture/subsystemTables.ts`](../../../../scripts/architecture/subsystemTables.ts)
and
[`scripts/architecture/subsystemTableCatalog.ts`](../../../../scripts/architecture/subsystemTableCatalog.ts).
Only the owner writes a table. Others read only the tables the owner lists in
`readableTables`, the way a surface exposes files; Document Store, for example,
exposes the document tables Container Contents' read model joins on. Anything
else goes through the owner's surface.

`bun run lint:architecture` type-checks each package that declares tables and
resolves every reference with the compiler's own symbols, so imports, re-exports
(cycles included), aliases, scopes, destructuring, `import()`, and object
properties resolve as they do at runtime. A re-export is not itself a use: each
table is checked where it is read or written. A file reaches a table by:

- naming it, directly or through any of those;
- reading it off a schema module namespace or schema catalog (the canonical
  76-table client SQLite catalog now lives in Rust under
  [`tearleads-client/src/schema/mod.rs`](../../../../packages/core/crates/tearleads-client/src/schema/mod.rs)),
  or Drizzle's `db.query`, including an alias or a destructured key of
  `db.query`;
- naming it in raw SQL in a string or template.

`db.query` serves each table under its export name, as a schema module
namespace keys it, and under every key of an exported schema object or of
whatever reaches `drizzle`'s `schema` option. A key two schemas share reads
every table either serves under it.

A column reference, destructured columns, `.from(...)`, a join, `typeof`,
`db.query`, and SQL `FROM`/`JOIN` read a table; `insert`, `update`, `delete`,
and SQL `INSERT`, `UPDATE`, and `DELETE` write it. Any other use, such as
passing the table to a helper or listing it for a loop, counts as a write, so an
indirect write cannot pass as a read. A schema value used where its tables
cannot be told apart, such as `Object.values(clientSQLiteSchema)`, a spread, or
a computed index or destructuring key, counts as writing every table it holds;
`db.query` passed along that way counts as reading every table it serves, or
every table when its type is `any` or `unknown`. Schema modules are exempt, and
so is the schema SQLite Runtime passes to `drizzle`, whose `db.query` reads are
checked where they happen. Raw SQL in the
[local schema step registry](../../../../packages/core/crates/tearleads-client/src/schema/migrations_registry.rs)
names no table use: a step is written against a table's shape before it, not
the current definition, and may backfill any table. Its Drizzle references are
still checked. The surface check sees none of this: schema imports
land in SQLite Runtime, which declares no surface, and raw SQL imports nothing.
Tolerated uses are listed by table in
[`scripts/architecture/subsystemTableBaseline.json`](../../../../scripts/architecture/subsystemTableBaseline.json),
which only shrinks like the surface baseline.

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
  `bunx tsc -p packages/<name>/tsconfig.json --noEmit`. An incremental
  `tsc --build` can report success while a dependent still uses the old shape.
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

## Tests behind ports

- Fakes implement the port, so a test needs no HTTP server unless it tests the
  trust boundary itself.
- A shared test helper may accept plain fake functions and adapt them to ports
  itself, as `cacheReferencedPolicies` does with `getCurrentPrincipalPolicy`
  and `getUserIdentity`. Tests that go through it do not change when a port
  does.
- Expensive signed fixtures are built once per test process and copied per
  caller with `structuredClone`. The copy drops symbol-keyed brands such as the
  [trusted-identity](../trusted-user-identity.md) brand, so rebuild those from
  the copied data.
