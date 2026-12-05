# @tearleads/api-cli

Server-side operations CLI for the Tearleads API. The deploy scripts run it
from source against each tier's PlanetScale database and R2 bucket; it can also
be compiled to a standalone Bun executable (`tearleads-api-cli`).

It is a separate deployable entry package: it depends on `@tearleads/api-shared`
for server infrastructure and **must not** import [`packages/api`](../api/)
(enforced by the
`api-cli-does-not-depend-on-api` dependency-cruiser rule).

```text
Usage: tearleads-api-cli <command>

Commands:
  blob-store:list-keys [--prefix <prefix>] [--with-size]    List configured S3 blob store keys
  designate-operator-org <organization-id> [--replace]    Make this organization the operator organization, whose administrators hold root
  migrate    Apply pending API database migrations
```

A missing command prints usage to stderr and exits `1`; an unknown command
prints only `Unknown command: <name>` — no usage — and exits `1`. `-h` /
`--help` prints usage to stdout and exits `0`.

## Commands

### `migrate`

Applies the pending Drizzle migrations to the API's Postgres database, after
refusing a database whose applied history this build's journal does not
extend (see [schema migrations](../../docs/developer/api/api-persistence.md#schema-migrations)).
Defaults `API_DATABASE` to `postgres` when unset, then calls
`initializeApiDatabase` from `@tearleads/api-shared/postgres`.

In the compiled executable the migration files are **embedded**: the build
bundles the SQL and JSON files under
[`packages/api-shared/drizzle`](../api-shared/drizzle/) as assets. The command
materializes them into a temp directory (`tearleads-api-migrations-*`), passes
it as `migrationsFolder`, and removes it afterwards. Run from source, no files
are embedded and `initializeApiDatabase` uses its own default folder.

Once the migration starts, both the success and failure paths attempt to close
the database and remove the temp folder; each attempt is guarded, so a failing
close or `rm` is reported rather than masking the other. The paths differ in
which error wins: when the migration itself fails, that error propagates and the
cleanup error is only logged; when the migration succeeds, a cleanup failure is
thrown. Cleanup is not reached at all if the `@tearleads/api-shared/postgres`
import fails, which happens after the temp folder is created.

Locally, prefer the wrapper — it fails early with setup instructions when no
Postgres connection variable (`DATABASE_URL`, `PGHOST`, …) is set, `pg_isready`
is available, and no server answers on the local socket or `localhost:5432`:

```bash
sh scripts/postgres/runPostgresMigration.sh
```

On deploy, [`packages/api/scripts/deployApi.sh`](../api/scripts/deployApi.sh)
runs it from source before
publishing the API Worker, with the tier's PlanetScale migration login on the
direct port 5432 read from the `postgres` Terraform stack output:

```bash
bun src/index.ts migrate
```

Runtime traffic uses the read/write login on pooled port 6432; the migration
login never reaches the Worker.

### `blob-store:list-keys`

Paginates `ListObjectsV2` over the configured S3 blob bucket and writes one key
per line to stdout. Blob uploads and promoted objects use
`organizations/<organizationId>/blob-stages/<stageId>` keys. To list one
organization's objects, pass `--prefix organizations/<organizationId>/`. If
`BLOB_OBJECT_STORE_S3_KEY_PREFIX` is configured, prepend that deployment prefix
too, for example `--prefix staging/organizations/<organizationId>/`.

| Flag | Effect |
| --- | --- |
| `--prefix <prefix>` (or `--prefix=<prefix>`) | Limit the listing to keys under `<prefix>` |
| `--with-size` | Prefix each line with the object size as `<size>\t<key>` |

Arguments are parsed in a single pass, so a literal `--with-size` passed as the
`--prefix` *value* stays the prefix instead of being read as the flag. Unknown
arguments and a `--prefix` with no value throw. A truncated S3 response without
a continuation token is an error rather than a silent short listing.

Requires these environment variables (read at command time, all validated):

| Variable | Required | Notes |
| --- | --- | --- |
| `BLOB_OBJECT_STORE` | yes | Must be `s3` |
| `BLOB_OBJECT_STORE_S3_BUCKET` | yes | |
| `BLOB_OBJECT_STORE_S3_REGION` | yes | |
| `BLOB_OBJECT_STORE_S3_ENDPOINT` | no | R2 account endpoint in deployment; LocalStack locally |
| `BLOB_OBJECT_STORE_S3_FORCE_PATH_STYLE` | no | `1`/`true` or `0`/`false`; any other value throws |
| `BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID` | no | Must be set together with the secret |
| `BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY` | no | Must be set together with the key id |

With neither credential set, the AWS SDK's default credential chain applies.

For the deployed R2 buckets, use the repo wrapper — it reads the tier's
`storage` Terraform stack output and invokes this command locally:

```bash
scripts/admin/listBlobBucketKeys.sh <staging|prod> [prefix] [--with-size]
```

### `designate-operator-org`

Makes an organization the **operator organization**. Root (the API's internal
`/root` operator routes, which back the root console's identity and
organization lookups, reports, audit trail, and account suspension; see the
[root operator API](../../docs/developer/operations/root-operator-api.md#root-access))
is administration of that organization (its reserved Admins group), so after
designation its administrators grant and revoke root by adding and removing
administrators in the app, each change a signed commit recorded in the root
audit trail. Administrators can read the organization's roster profiles, so
the root console can name every operator. Root grants
no access-plane keys and is never exposed as a user-facing feature.

```bash
tearleads-api-cli designate-operator-org <organization-id> [--replace]
```

Create the organization in the app first, as an organization of its own (not
anyone's personal organization), and copy its ID before starting a trial for
it. The command reads the
database the same way `migrate` does (`API_DATABASE` defaults to `postgres`,
connection variables from the environment). In one transaction it:

- refuses an unknown organization, anyone's personal organization or the
  replacement provisioned for one, one being or already purged or past its
  purge date, one funded by a payment provider or with a checkout Stripe could
  still settle (one started within the last day), and one that has started a
  trial or holds sync seats;
- refuses to replace a designated organization unless `--replace` is given;
- locks both organizations as group commits do, so a concurrent Admins or
  Members commit lands either before the designation reads the groups or after
  it commits;
- records the designation, gives the organization a sync entitlement that never
  lapses and a sync seat for every current member (later members get seats as
  they join, with no plan limit), and lapses a replaced organization's
  entitlement, releasing its seats (it may be purged after the usual grace
  unless its administrators subscribe);
- records `root.operatorOrganization.designate`, then `root.access.grant` for
  each administrator who gains root and `root.access.revoke` for each who loses
  it, all
  with no actor (`root_audit_events`).

It prints the organization and who gained or lost root. Designating the current
organization again changes and records nothing. Administrators of the operator
organization cannot be suspended; remove them from its Admins first.

Use the repo wrapper. For `staging` or `prod` it reads the tier's migration
login from the `postgres` Terraform stack output (`api_connection`), as the API
deploy does, and runs the command from source; `dev` uses the inherited
Postgres environment or the development defaults:

```bash
scripts/admin/designateOperatorOrg.sh <dev|staging|prod> <organization-id> [--replace]
```

## Local development

```bash
bun src/index.ts --help                      # from packages/api-cli
bun src/index.ts blob-store:list-keys --with-size
bun run migrate                              # bun src/index.ts migrate
bun run test                                 # bun test src
```

## Build

```bash
bun run build                                # packages/api-cli/dist/tearleads-api-cli
```

[`scripts/buildApiCliExecutable.ts`](scripts/buildApiCliExecutable.ts) compiles
from the repo root to a single
executable. The target defaults to `bun-linux-x64` and can be overridden with
`BUN_COMPILE_TARGET`: Linux x64/arm64/aarch64, or Darwin x64/arm64 for local
executable tests. `BUN_COMPILE_OUTFILE` selects an isolated output path; it
defaults to `packages/api-cli/dist/tearleads-api-cli`.

The explicit repository build root preserves the embedded schema asset paths.
The compiled CLI test runs from outside the checkout and initializes a fresh
Postgres database twice, so it exercises packaging and idempotent
initialization. It needs a server (`DATABASE_URL`), so it runs in the Postgres
concurrency lane and is skipped elsewhere.
Nothing deploys the executable; the Workers deployment runs the CLI from source.
