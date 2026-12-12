# Generated artifacts

Checked-in files that tools write and checks keep current. Do not edit them by
hand: change their source and regenerate. The website renders them as the
[API reference](https://tearleads.com/docs/api/) and the
[database schema reference](https://tearleads.com/docs/database/).

| File | Written by | From | Checked by |
| --- | --- | --- | --- |
| [`openapi.json`](openapi.json) | `bun run generate:openapi` | the operation contracts in [`packages/validators`](../packages/validators/) | `bun run lint:openapi`, and `bun run lint:openapi:compatibility` against main |
| [`database/postgres.json`](database/postgres.json) | `bun run generate:database-reference` | the Drizzle schema in [`packages/api-shared`](../packages/api-shared/) | `bun run lint:database-reference` |
| [`database/sqlite.json`](database/sqlite.json) | `bun run generate:database-reference` | the Rust schema catalog in [`packages/core`](../packages/core/) | `bun run lint:database-reference` and the catalog's drift test |
