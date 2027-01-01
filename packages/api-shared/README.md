# @tearleads/api-shared

The API's persistence layer: the Drizzle schema, its generated migrations, the
database adapters, and the settings of the blob store. Both the
[API](../api/README.md) and the [operations CLI](../api-cli/README.md) build on
it, and those two packages never import each other. It stays below them and
depends only on `@tearleads/crypto`, `@tearleads/loro`, and database drivers.

## Entry points

| Entry point | Use for |
| --- | --- |
| `@tearleads/api-shared` | Database types and lifecycle (`db`, [`initializeApiDatabase`](src/adapters/postgres.ts), [`closeApiDatabase`](src/adapters/postgres.ts)) |
| `@tearleads/api-shared/postgres` | The database adapter, selected by `API_DATABASE` |
| `@tearleads/api-shared/postgres-transport` | The Workers Postgres transport, without initializing a database |
| `@tearleads/api-shared/environment` | The first of several environment variables that is set and not blank |
| `@tearleads/api-shared/s3-settings` | The S3 blob store's settings, read from the environment. It opens no connection |
| `@tearleads/api-shared/schema` | Drizzle table definitions |
| `@tearleads/api-shared/statement-observer` | Every statement the ORM sends, for measurement harnesses: only `packages/performance` and tests may import it. It initializes no database |

[`src/adapters`](src/adapters/) holds the PGlite (memory) and Postgres
adapters, request-scoped transactions, the statement counters behind the
API's request-cost reporting, and the readers of environment settings. [API persistence](../../docs/developer/api/api-persistence.md)
describes each adapter, its environment variables, and the stored-shape
invariants.

## Schema changes

The schema evolves through append-only migrations in [`drizzle/`](drizzle/),
starting from `0000_greenfield_baseline`. Never edit, rename, or delete a
migration once it is on `main`: deployed databases have applied it, and
`migrate` refuses a journal that no longer matches what a database applied. A
correction is a new migration.

After editing [`src/schema`](src/schema/), generate the next migration and
commit it with the schema change:

```sh
cd packages/api-shared
bun run db:generate --name <change>
```

For a data backfill or SQL that drizzle-kit cannot infer, generate an empty
migration and write its SQL:

```sh
bun run db:generate --custom --name <backfill>
```

Write each migration so the previous Worker still works against it. The
project is greenfield: a migration need not preserve existing data. One that
cannot run on a database holding data says in its header comment that it needs
a reset (see
[schema migrations](../../docs/developer/api/api-persistence.md#schema-migrations)).
If `main` gains a migration while your branch has one, delete yours (its SQL
file, snapshot, and journal entry), merge, and generate it again, so it sorts
last. `bun run lint:api-migrations` and the drift test in
[`src/migrationDrift.test.ts`](src/migrationDrift.test.ts) catch both mistakes.
Every table carries a doc comment, and every column a note, under the table's
`Columns:` heading or in a comment on the property. Each `Indexes:` item opens
with the columns of a key the table declares, in order, with its `where`
predicate when the index is partial; delete the item when you drop its index.
Run `bun run generate:database-reference` from the root and commit
[`generated/database/postgres.json`](../../generated/database/postgres.json),
which the website renders as the
[Postgres schema reference](https://tearleads.com/docs/database/postgres/), in
the same change; `bun run lint:database-reference` fails when it is stale or
when a table, column, or `Indexes:` item breaks these rules (see
[static analysis](../../docs/developer/static-analysis.md#database-schema-reference)).
Update the table-count pins in
[`src/schemaBootstrap.test.ts`](src/schemaBootstrap.test.ts) and
[`packages/api-cli/src/compiledMigrations.test.ts`][file-1] when tables are
added or removed. The [operations CLI](../api-cli/README.md#migrate) applies
pending migrations to a deployed tier.

[`scripts/dropOwnedObjects.ts`](scripts/dropOwnedObjects.ts) drops every object
the connected login owns. It
runs only during an authorized teardown of a whole tier.

## Tests

```sh
bun run --cwd packages/api-shared test
```

[file-1]: ../api-cli/src/compiledMigrations.test.ts
