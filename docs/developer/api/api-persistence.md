# API Persistence

The API defaults to in-memory persistence for local development and tests.

## Database

Use `API_DATABASE` to select the database adapter:

- `memory` or unset outside production: in-memory PGlite with the API Drizzle
  migrations applied at startup.
- `postgres`: node-postgres with the API Drizzle migrations applied by the
  deployment migration command.

PostgreSQL is the only API database dialect; PGlite runs the same schema in
process. Production and staging use PlanetScale PostgreSQL and independent
Cloudflare R2 buckets for encrypted [blobs](../../glossary/content.md#blob).
Runtime database roles and schema migration credentials are separate.

Commit checkpoints stay tracked by default. The optional
[primary-only read contract](primary-only-reads.md) supports explicitly owned
direct routing without enabling it in existing deployments.

### Schema migrations

The schema evolves through ordered Drizzle migrations in
[`packages/api-shared/drizzle/`](../../../packages/api-shared/drizzle/), starting
from `0000_greenfield_baseline`. The deployment's `migrate` command applies the
pending ones in one transaction and records each in Drizzle's journal
(`drizzle.__drizzle_migrations`); repeating it on a current database changes
nothing. Before applying anything it refuses a database whose applied
history the build's journal does not extend: an edited migration, a migration
that sorts before an applied one, or a database a newer build migrated. It
holds a Postgres advisory lock across that check and the migrations, so
concurrent migrates run one at a time.

Migrations are append-only. To change the schema, edit
[`src/schema`](../../../packages/api-shared/src/schema/) and generate the next
migration; for a data backfill, generate an empty custom migration and write
its SQL. The [package guide](../../../packages/api-shared/README.md#schema-changes)
has the commands. Three checks hold the history:

- `bun run lint:api-migrations` (in `check:fast`) fails when a branch edits,
  removes, or reorders a migration that exists on its base branch, or adds one
  that does not sort after the base's newest.
- The schema drift test in [`packages/api-shared`](../../../packages/api-shared/)
  fails when [`src/schema`](../../../packages/api-shared/src/schema/) differs from
  the newest migration snapshot.
- `migrate` checks the applied history, as above.

Deploys run `migrate` before publishing the Worker, and the previous Worker
keeps serving until then, so a migration must not break the build still
running: add a column nullable or with a default, and drop or tighten an old
column only in a later release, once no running Worker reads it. A migration
that breaks this on purpose says so in its header comment.

The project is greenfield: a migration need not preserve existing data. One that
cannot run on a database holding data says in its header comment that it needs a
[reset](../operations/greenfield-reset.md), as `0008` and `0010` do. Postgres
runs DDL inside the migration transaction, so `CREATE INDEX CONCURRENTLY` cannot
appear in a migration.

The local client database has its own
[migration ledger](../../../packages/client-sdk/src/data/sqlite/migrations/README.md).
A database older than the client baseline still fails with a "reset the local
database" error. Local backups carry the client ledger; restore refuses a
backup from a newer client and migrates an older one. Backup imports require
format version 18. Request validation and signed-history verification enforce
the active protocol throughout normal operation.

### Signed-shape invariants

Signed-shape changes are flag days: stored rows in another shape are refused
outright
([`assertExactKeys`](../../../packages/crypto/src/keying/core/shared.ts)), never
migrated or dual-read, so deploying one onto an existing database requires
resetting every server and client database. A migration cannot rewrite signed or
encrypted content. The stored shapes enforce:

- Principal wrapping-key [epochs](../../glossary/keys.md#epoch) and
  [principal-state](../../glossary/principals.md#principal-policy-state) versions
  are positive safe integers in signed states, references, wire validation, SDK
  records, and persistence. PostgreSQL stores them, including the manifest principal-head
  projections, as range-constrained `bigint`. Genesis starts at epoch 1 and each
  rotation advances exactly one epoch.
- Durable `principal_policy_commits` receipts bind exact compound policy
  requests to their original results. Each compound commit's container
  mutation acknowledgement keeps a domain-separated SHA-256 of its request's
  canonical JSON, not the request, and an exact replay must match it.
- Signed artifacts ([events](../../glossary/access.md#access-event),
  [manifests](../../glossary/access.md#access-manifest), principal states) carry
  a canonical millisecond ISO-8601 `signedAt`; any other encoding fails
  verification.
- [Content write headers](../../glossary/content.md#signed-write-header) carry
  `dependencyManifestHashes`; a header without that citation is refused on read
  and never re-served.
- Container manifests carry `systemSlot`. A create whose slot the organization
  already holds trips `containers_org_system_slot_idx` and returns an uncoded
  409 with `systemSlotTaken: true`; other unique and serialization failures in
  a container mutation return 409 `container_mutation_state_stale` with a fixed
  message, never the driver's statement text.
- [Container path](../../glossary/access.md#authorizing-container-path) references
  and direct-user container KEK wraps bind each direct-user recipient to their
  verified `user_device_states` head (`referencedUserDeviceHeads` on container
  manifests and rotating/granting event bodies, `user:<userId>:<n>:<stateHash>`
  on recipient targets). Principal member envelopes similarly commit
  `userDeviceStateHash` and `userKeyEpoch` into `memberEnvelopesRoot`, and
  registration commits the user's genesis `user_device_states` row atomically
  so every newly created principal and container wrap targets a user encryption
  key epoch rather than the root recovery key (`0022_user_key_wraps.sql`).
  Principal policy states commit `signerDeviceId` into their signed header
  (`0023_device_signed_policy_states.sql`), and organization leave requests and
  replacement authorizations commit `signerDeviceId` and `signerKeyFingerprint`,
  so enrolled devices can sign policy states, leave requests, and replacements
  without touching the root signing key.
- [Container path](../../glossary/access.md#authorizing-container-path) references
  resolve against live `containers` rows; a path through a missing container
  fails with 409 `container_unavailable`.
- Document and blob [content-key](../../glossary/keys.md#content-key) wraps
  encapsulate under ML-KEM-1024 to the target container's signed
  `containerKeyPublicKey` (`kemCipherText` + HKDF-SHA-256 + AES-256-GCM) and
  authenticate the suite, object id, content-key epoch, target, and public-key
  fingerprint as HKDF info and AES-GCM associated data. Each document
  content-key epoch also stores its write-once ML-DSA-87
  `signed_bundle` (committing to `openingContainerManifestHashes`,
  `authorizingManifestHashes`, `contentKeyCommitment`, `predecessorBridgeHash`,
  and `sealedKeyringHash`) and, for epochs `>= 2`, its `predecessor_bridge` and
  fixed-width `sealed_keyring` (`0026_document_content_key_bundles.sql`), served
  through writer projections and paginated `GET /documents/{documentId}/dek-log`.
  Migration `0026` adds `signed_bundle` as `NOT NULL` with no default and
  replaces the legacy symmetric wrap suite (`#3588` Options 2B and C1): it fails
  on databases holding old epoch rows and requires the reset above and fresh
  client databases.
- Each document content-key epoch stores the
  [content-key commitment](../../glossary/keys.md#content-key-commitment) its
  opening bundle declared, and every document update envelope names it
  ([#3194](https://github.com/a2f0/tearleads/issues/3194)). Migration `0008`
  adds `content_key_commitment` as `NOT NULL` with no default, so it fails, and
  rolls back, on a database that still holds epoch rows: deploying it requires
  the reset above and fresh client databases.
- Each document update stores the
  [dependency frontiers](../../glossary/sync.md#dependency-frontier) its writer
  signed (#3194). Migration `0010` adds
  `document_updates.dependency_version_vector` as `NOT NULL` with no default,
  so it fails, and rolls back, on a database that still holds update rows.
  Deploying it requires the reset above and fresh client databases. The reset
  stops old writers with the API maintenance Worker before it drops data and
  publishes the API Worker only after `migrate`, so no Worker that predates the
  column writes to the migrated table.
- A [rotation baseline](../../glossary/keys.md#rotation-baseline) is an ordered
  group of ordinary update rows, its segments
  ([#3238](https://github.com/a2f0/tearleads/issues/3238)). Each segment's
  signed metadata carries `baselineId` and `baselineSegmentIndex`, and the
  final segment's also carries `baselineSegmentCount`,
  `baselineSegmentsDigest`, and an optional `coversThroughUpdateId`. Migration
  `0015` adds the `document_updates` columns `baseline_id`,
  `baseline_segment_index`, `baseline_segment_count`, and
  `baseline_segments_digest`, keeps `baseline_covers_through_update_id`, and
  drops `baseline_source_version_vector`: what a group covers is read from
  its segments' spans. `document_updates_baseline_idx` becomes partial on
  `baseline_id is not null`, and the unique partial index
  `document_updates_baseline_segment_idx` covers
  `(baseline_id, baseline_segment_index)`. A baseline stored as one snapshot
  row signed fields no build reads, so it can never authenticate again. The
  migration first adds a check constraint that fails, and rolls back, on a
  database that still holds such a row, then drops the column. Deploying it
  requires the reset above.
- A rotation baseline too large for one request is
  [staged](../../sync/document-rotation-baselines.md#a-baseline-staged-ahead) and
  committed by reference. Migration `0016` adds `document_baseline_stages`
  (one row per open stage, with its staged byte and span counts),
  `document_baseline_segments` (each staged segment's ciphertext, signed
  vectors, write header, content record, and nonce domain), and
  `document_baseline_segment_spans`. It makes
  `document_updates.encrypted_data` nullable: a segment a stage committed
  keeps its ciphertext in its `document_baseline_segments` row, and the
  check constraint `document_updates_payload_by_reference` keeps a null
  payload to baseline segments. Every reader of a payload goes through the
  update row and joins the staged row by update id
  ([`documentUpdatePageRows.ts`](../../../packages/api/src/documents/documentUpdatePageRows.ts)),
  so a staged segment no request committed is never read. The unique index
  `document_updates_baseline_segment_idx` gains `document_id` first: a
  `baselineId` is its writer's choice and names a group only within its
  document. The stage tables are new. On `document_updates` the migration
  rebuilds that index and adds the check constraint, and each statement
  locks the table while it scans every row, so like `0015` it is applied
  through the reset above, to empty tables. The previous Worker would read a
  null payload once a stage commits, so the Worker ships with the schema.
- Signed write headers are the write-integrity mechanism (see
  [document write integrity](../../sync/document-rekey-and-audit-history.md#write-integrity));
  there is no server-side audit hash chain. A
  [rotation baseline](../../glossary/keys.md#rotation-baseline) segment's update
  row keeps only the signed baseline fields its readers consume, and
  `access_events.dependency_manifest_hashes` is the only copy of an event's
  dependency citations.
- The client SDK's outbound write queue lives in `document_history_updates`
  (`update_id` plus the queue columns). A local database without `update_id`
  is refused at startup with the obsolete-schema error, and edits it had not
  synced are discarded with the reset. No queued row is a rotation baseline,
  so local schema step 15 (`drop_queued_baseline_source_version`) drops the
  `source_version_vector` column that marked one. No shipped writer set it;
  a database that holds a row with one is refused and needs a reset.
- Login challenges are signed for the API origin
  (`tearleads.auth.challenge.v2`), and production requires `API_PUBLIC_ORIGIN`,
  so clients and the API release together.

[Organization](../../glossary/principals.md#organization) purge
(`status = "purged"`) is terminal and not a reset: the organization row
survives, but every container, document, and blob mutation in that organization
is refused with `402 billing_inactive`, and a [replacement
organization](../billing/billing-purge-recovery.md) is provisioned under a fresh
organization id. Purged ids are never recreated under the same
`(kind, organization, id)` key, so client
[checkpoints](../../glossary/sync.md#checkpoint) keyed that way cannot observe a
false rollback.

### Restored discovery cursors

When restoring an older database snapshot, rotate its discovery key on the
restored writer before reopening API traffic. A restore can reuse published
positions while devices still hold later cursors. Run this once on the
restored database. Devices then replay each lane in bounded pages.

```sql
UPDATE drizzle.discovery_cursor_key
SET key_material = gen_random_uuid()::text || gen_random_uuid()::text
WHERE singleton;
```

### Connection settings

When `NODE_ENV=production`, `API_DATABASE` must be set explicitly.

Postgres accepts either a connection URL:

```sh
API_DATABASE=postgres DATABASE_URL=postgres://user:password@localhost:5432/tearleads bun run --filter=@tearleads/api dev
```

or discrete env vars:

```sh
API_DATABASE=postgres \
POSTGRES_HOST=localhost \
POSTGRES_PORT=5432 \
POSTGRES_USER=tearleads \
POSTGRES_PASSWORD=secret \
POSTGRES_DATABASE=tearleads \
bun run --filter=@tearleads/api dev
```

In development, `API_DATABASE=postgres` falls back to local defaults when no
Postgres connection env vars are set:

- Linux: `/var/run/postgresql`, port `5432`, current OS user, database `tearleads_development`
- macOS: `localhost`, port `5432`, current OS user, database `tearleads_development`

Dev helpers:

```sh
sh scripts/postgres/setupPostgresDev.sh
sh scripts/postgres/runPostgresMigration.sh
API_DATABASE=postgres bun run --filter=@tearleads/api dev
```

To reset only the local dev database:

```sh
sh scripts/postgres/reset.sh
```

The reset script only drops `tearleads_development`.

API package tests run on in-memory PGlite:

```sh
bun run --filter=@tearleads/api test
```

The multi-connection races (`*.pg.test.ts`) skip on PGlite; the Postgres
concurrency lane runs them against a real server:

```sh
bun run test:postgres-concurrency
```

## Blob Object Store

Use `BLOB_OBJECT_STORE` to select blob storage:

- `memory` or unset outside production: in-process loopback S3 server backed by
  memory (`127.0.0.1` on an ephemeral port, started lazily on first use),
  issuing signed upload and download URLs so local development exercises the
  direct-to-storage client flow without Docker or LocalStack. The listener is
  loopback-only (matching the development API's loopback policy); for Android
  emulators (`10.0.2.2`), setting `API_IDENTITY_TRUST_DOMAIN` or
  `API_PUBLIC_ORIGIN` to `10.0.2.2` automatically advertises `10.0.2.2` on the
  bound port, and port-forwarded setups can override the advertised endpoint
  with the env vars below.
- `s3`: S3-compatible object store.

When `NODE_ENV=production`, `BLOB_OBJECT_STORE` must be set explicitly.

Local in-process S3 env vars (used when `BLOB_OBJECT_STORE` is `memory` or
unset):

- `BLOB_OBJECT_STORE_LOCAL_PORT` (defaults to `0` for an ephemeral port on
  `127.0.0.1`)
- `BLOB_OBJECT_STORE_LOCAL_PUBLIC_ENDPOINT` (optional base URL signed into
  client upload/download URLs, such as `http://10.0.2.2:4567` or a forwarded
  origin)

S3 env vars:

- `BLOB_OBJECT_STORE_S3_BUCKET`
- `BLOB_OBJECT_STORE_S3_REGION`
- `BLOB_OBJECT_STORE_S3_ENDPOINT` for S3-compatible services such as LocalStack
- `BLOB_OBJECT_STORE_S3_FORCE_PATH_STYLE`
- `BLOB_OBJECT_STORE_S3_ACCESS_KEY_ID`
- `BLOB_OBJECT_STORE_S3_SECRET_ACCESS_KEY`
- `BLOB_OBJECT_STORE_S3_KEY_PREFIX`

Blob keys are `organizations/<organizationId>/blob-stages/<stageId>`. Promotion
retains the [stage](../../glossary/content.md#blob-stage) key; GC aborts uploads
and deletes objects using that stored key. Expiry cleanup deletes the key even
after aborting a pending stage's upload, since a bind may have assembled the
object before marking the stage complete. The optional S3 key prefix wraps it as
`<prefix>/organizations/<organizationId>/blob-stages/<stageId>`. The API and GC
must use the same bucket and prefix configuration.

Uploads use the multipart staging and [attachment
plane](../../glossary/content.md#attachment-plane). Stage initiation describes
the parts the client sends first (byte length and base64 Content-MD5 of up to
four, its upload concurrency), and the response returns each one's upload
source, so those parts need no authorization request. Immediately before sending
any other part, or renewing one whose URL failed, the client calls authenticated
`POST /blobs/stages/multipart/{stageId}/parts/{partNumber}/upload` with its
upload ID, byte length, and base64 Content-MD5. The API checks the stage owner,
expiry, completion state, upload ID, and bounded part metadata, then signs only
the stored object key and requested part. The client sends a binary `File`
directly to S3/R2 with Content-MD5; the signature binds its length and checksum.
Parts are [capped at 32 MiB](../../limits-hard.md#blobs). Part numbers are also
bounded by the staged size and S3/R2's
[5 MiB nonfinal-part minimum](../../limits-soft.md#object-storage), so small
stages cannot authorize thousands of stored parts. File bodies preserve binary
data through the Capacitor HTTP bridge. Storage requests carry no API
authorization; browser requests also omit cookies and referrers and reject
redirects, and physical-device enforcement of these fetch options is unverified.

Each part URL lasts at most 300 seconds, capped by the stage's remaining
lifetime. A file can take longer than five minutes: later chunks receive new
URLs just before sending, while the stage ID, upload ID, and earlier part ETags
stay the same, so refreshing a URL does not restart or invalidate earlier
chunks. A rejected or failed request can reauthorize and retry the same
immutable part once, with a short backoff for storage throttling or server
errors. Interrupted uploads retain resumable stage state and reconcile actual
stored parts through `ListParts`; URLs are never persisted as resume state. The
one-hour stage lifetime is separate: URLs do not extend it, and an expired
stage cannot be completed. No client-side five-minute timer aborts an accepted
request.

[Attachment binding](../../glossary/content.md#attachment-binding) completes the
stage: before its transaction it assembles parts 1..k of the stage's upload (the
run covering exactly the declared length, so a stray higher part is left out)
and reads the assembled object once. That one read, the store's completion
readback, verifies the complete length and SHA-256 and also parses the envelope
header, which is judged only after the digest matches. A bind retried after an
earlier bind completed the stage reads the object once itself. The first parts'
upload sources are issued before the stage row is written, so a signing failure
aborts the fresh upload instead of leaving a stage for expiry cleanup. There is
no separate completion request. Content-MD5 is a transport checksum, not a
replacement for that integrity check. Direct uploads remove the part payloads
from the Worker but retain this final verification read. A completed or aborted
multipart upload consumes its upload ID, so old part URLs cannot replace a
committed blob. Storage failures are reported separately from API connectivity.

Downloads first call authenticated `GET /blobs/{blobId}/download`. The API
checks current read access and returns the encrypted length, SHA-256, and a
signed GET URL valid for 300 seconds. The client fetches those bytes directly
with the same storage fetch options, then verifies and decrypts them. When a
store omits signed download URLs (or a storage download fails), the client
falls back to the authenticated `GET /blobs/{blobId}/bytes` stream.

Expiry limits when a storage request can start; it does not abort an accepted
download after five minutes. A URL remains usable by anyone holding it until
expiry, even if application access is revoked during that window. Do not log
or persist signed URLs. Descriptor and object responses use
`Cache-Control: no-store`. The client refreshes a rejected URL once, including
browser network errors caused by R2's missing CORS headers on expired responses.
An interrupted body fails normally; retrying the download gets a new URL and
starts over. Automatic byte-range resumption is not implemented.
If direct storage requests still fail, the client falls back once to the
authenticated `GET /blobs/{blobId}/bytes` stream, which also serves native HTTP
bridges that cannot use the signed URL. The fallback checks current access
again and retains length, hash, and decryption checks. Storage failures alone
do not mark the API offline. Accepted streams are never silently restarted or
switched to the fallback after delivering bytes.

The S3 endpoint must be reachable from the client, not just the API. Private R2
blob buckets allow cross-origin GETs and PUTs from any origin to support web,
desktop, and mobile clients; valid signatures are still required. Deploy the
storage stack's CORS configuration before the API and clients that depend on
it. For other S3 providers, apply the equivalent GET/PUT rule in
[`scripts/localstack/blobTransferCors.json`](../../../scripts/localstack/blobTransferCors.json).

LocalStack helper:

```sh
sh scripts/localstack/setupLocalS3.sh
set -a
. ./.secrets/staging/dev.env
set +a
bun run --filter=@tearleads/api dev
```

The helper configures blob transfer CORS and enables LocalStack signature
validation. LocalStack is a development emulator, not a test of production IAM
policy.

To clear objects from the configured LocalStack bucket:

```sh
sh scripts/localstack/reset.sh
```
