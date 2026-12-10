# Epoch 5 optimization decisions

Decision log for Performance Epoch 5, opened on 2026-12-10 after 270 commits
on `main` since Epoch 4's final snapshot. No efficiency issue was open and no
`packages/bob-and-alice` scenario was failing, so the queue is the reconciled
output of one bounded combined audit (three protocol slices, three database
slices) at `131ae7e9e`, ranked by where the baseline holds its mass.

- Baseline snapshot: [`000-baseline`](../results/epoch-5/snapshots/000-baseline.json).
- Drift since Epoch 4 final (`cc08b6a3d` -> baseline): canary requests
  `201 -> 212`, canary response bytes `+28.6%`, client SQLite statements
  `68,035 -> 82,151` (`+20.7%`), scenario HTTP requests `3,485 -> 4,072`,
  cold 54-folder pull `20.5 -> 23` requests (`15 -> 18` serial) and
  `2.05 MB -> 2.59 MB` HTTP response.
- Where it came from: signed per-user device chains (`#3551`–`#3632`) carry
  every added canary request, `493` of the `587` added scenario requests, and
  the cold pull's three added serial requests; signed content-key bundles and
  ML-KEM content keys (`#3609`, `#3614`) carry most of the byte growth (about
  `10 KB` per document on first delivery, a necessary cost); background search
  and calendar indexing (`#3544`, `#3744`, `#3814`) is about `47%` of the
  client SQLite drift; the recovery summary read model (`#3629`) adds about
  `2,650` client statements.

Proposal ids are disjoint by audit slice: `PB` bootstrap-and-session, `PK`
projections-and-keying, `PP` policy-reads, `DS` client-sync-persistence, `DK`
client-principal-and-keying, `DA` api-access-and-projections.

## Measurement decisions

### `E5-M1` — Probes follow the app's runtime binding (`shipped`, `#3836`)

- **Context**: `perf:reload` failed at its first peer edit and, once that was
  repaired, at the first note created after a reload. Neither was a product
  defect. The simulated second device reused the first device's session, so
  it never enrolled the device key its writes are signed with. A reloaded
  device reads its user encryption keys from its database after startup; the
  probe bound its device-first view to the runtime at two fixed points and
  never again, so the view's sync lane stayed unready and nothing it created
  was sent. The app rebinds the view on every runtime change.
- **Decision**: the peer device signs in for itself, and every probe view
  follows `sdk.runtime` after the launch's ordered binds. A host that binds a
  view once is silently never ready; the probe is the cheapest place to keep
  catching that.

### `E5-M2` — The sweep owns its scratch databases (`shipped`, `#3836`)

- **Context**: five probes failed before measuring: their scratch databases
  held rows from Epoch 4, and a signed-shape flag-day migration that adds a
  required column cannot apply to non-empty tables.
- **Decision**: `perf:sweep` drops and creates each probe's scratch database
  just before the probe runs (only the six fixed `tearleads_*_probe` names,
  on a loopback server). A probe run on its own keeps the database it is
  given.

## Planned queue

### `E5-P1` — Sign-in stops re-reading its own device chain (`planned`)

- **Proposals**: `PB1`, `PP1`, `PP3`, `PB3`, `DA5`.
- **Context**: every sign-in on an enrolled install reads
  `GET /auth/device-states/:userId` from version `0` and then
  `GET /auth/device-state/keys` (two serial requests, about `20 KB`), straight
  after a registration that authored that state, and four other readers
  bypass the resolver that can extend from held progress. Measured: `6`
  canary requests, `222` scenario requests, two of the cold pull's three
  added serial requests.
- **Constraints**: device-chain verification, rollback and equivocation
  detection against the stored checkpoint, removal discovery, two-factor
  enforcement, and no-brick all hold; skipping the keys read is sound only
  where the enrollment row stores the key-epoch secrets recovered at its
  checkpoint.

### `E5-D1` — Set-load writer-projection and pull reads (`planned`)

- **Proposals**: `DA1` to `DA4`.
- **Context**: both writer-projection batch routes issue `11` statements per
  extra item inside one serial read transaction (`8 + 11n`); sync and pulls
  select a `sealed_keyring` they never serve; single-item reads repeat a head
  or key-epoch read with identical binds.
- **Constraints**: same rows, per-item `403`/`404`/`409` isolation, no added
  lock, PostgreSQL and PGlite parity; reusing a held `container_key_epochs`
  row needs the table to be insert-only; reusing locked head rows in pulls
  needs link-projection rows to be write-once per manifest hash.

### `E5-D2` — Index passes read their state once (`shipped`)

- **Proposals**: `DS1a`, `DS1b` (checkpoint `001-index-pass-state`).
- **Context**: each persisted save starts a search pass and a calendar pass,
  and each indexed document paid two schema probes, a read of the existing
  row, and an insert followed by a re-select of its rowid.
- **Decision**:
  - One read per indexed document returns the stored entry and the FTS5
    table list, inside the write transaction, and the insert returns its
    rowid (`INSERT ... RETURNING`). The table list is read there and not once
    per pass on purpose: a backup restore between candidate listing and the
    write drops the FTS5 tables, a list read earlier would be stale, the
    insert would throw, and the index machine does not rerun a failed pass.
  - The counts scan also counts the stored entries it joined, so the
    per-entry orphan scan runs only when stored entries outnumber them. A
    pass with nothing to index returns on that one statement per index.
  - A pass that began with something to index always counts again at the
    end, whatever it indexed: a candidate it did not index was deleted,
    shelved, or indexed by another tab before or after it was listed, and
    each of those moves a count. The first cut reused the starting counts
    when nothing was indexed; review found both races, and since a pass with
    nothing to index never reaches the batch loop, the reuse saved nothing.
- **Measured**: index statements in the four indexing canaries
  `4,738 -> 2,878`; canary client SQLite statements `82,151 -> 78,665`.
  Transaction controls do not move: every indexing pass in the canaries lists
  one candidate, so batching upserts per transaction saves nothing there.

### `E5-D3` — Client read models and keying statements (`planned`)

- **Proposals**: `DS2`, `DS3`, `DS5`, `DK1`, `DK3`.
- **Context**: the recovery summary runs four grouped counts per refresh
  (`663` refreshes); the container item window runs its heavy query twice
  (count, then page) for pages that average `3.3` rows; key-envelope
  candidates take five serial reads per fingerprint; a pin upsert rewrites
  rows that did not change; a read takes the mutation lock and a transaction.

### `E5-P2` — Writer-projection wire (`PK2`, `PK1`, `planned`)

- **Context**: a document projection read that carries an abort signal
  bypasses the shared cache and the in-flight map, so attachment hydration
  reads the same document twice back to back; signed content-key bundles have
  no citation class, so a warm document projection read redelivers about
  `10 KB` the client holds.

## Open: argument not closed or decision needed

### `E5-O1` — Directory currency on an operation's first request (`PP2`, `open`)

- **Would save**: the per-operation discovery read (`18` canary and `282`
  scenario requests, one serial round trip ahead of each write).
- **Why not this pass**: not traced whether every write route cites the
  directory head; `PrincipalRecoveryReuse.tla` binds the recovery memo to a
  hint epoch observed before the reads and needs a variant for first-request
  observation.

### `E5-O2` — Memberships on the interest acknowledgement (`PB2`, `open`)

- **Would save**: `GET /organization-memberships` on every unchanged connect.
- **Why not yet**: the server half (the acknowledgement builder) was not
  read. Epoch 3's `P3` proposed a memberships revision on the same frame.

### `E5-O3` — Set reads in discovery and projection recovery (`open`)

- **Proposals**: `DS4`, `DK2`.
- **Would save**: about `420` client statements per `100` documents on a
  first reload (`DS4`); the largest scenario statement, `25,351` single pin
  reads (`DK2`).
- **Why not this pass**: each replaces a read taken immediately before its
  use with one taken before the loop; the recheck under `BEGIN IMMEDIATE`
  was confirmed for one consumer only (`DK2` is the unshipped half of
  Epoch 3's `D2`).

### `E5-O4` — Cite directory payloads for unplaced targets (`PK3`, `open`)

- **Would save**: `18.4 KB` across `16` of `29` projection responses.
- **Why not this pass**: the "citations never leave the target's
  organization" rule needs an owner's ruling before an unplaced target may
  cite the active organization's directories.

### `E5-O5` — Index only the documents a save changed (`DS1c`, `open`)

- **Would save**: the scans of every document that each save still runs
  (about `7 ms` per save at `10,000` documents after `E5-D2`).
- **Why not this pass**: the local document indexes promise that a write
  which bypasses the document stores, and so sends no notification, reaches
  them at the next pass. Several writers change indexed state without a
  persisted-document event: a save that returns unsettled or after its
  context retired, the peer-rebase install, the registration bootstrap,
  remote reset, backup restore, the Rust engine's `saveDocument`, and another
  tab. Indexing by changed id would turn "the next pass" into "the next full
  reconcile".
- **Routes that would close it**: a durable staleness marker (an
  indexed-version stamp on `documents` with a partial index, or triggers,
  which would be the client schema's first), or indexing by id plus a
  time-bounded full reconcile, which changes the documented guarantee to a
  bounded delay. Either is an owner's decision.

## Declined / refuted candidates

### `E5-X1` — One provisioning signature over registration artifacts (`declined`)

- **Proposal**: replace the `26` per-artifact signatures of a registration
  (`55%` of its `291 KB`) with one signature over their hashes.
- **Why declined**: every byte is a distinct signed artifact, public key, or
  KEM ciphertext the server stores (zero repeated subtrees). The change would
  alter stored artifact formats and the "signed write header on every content
  record" guarantee: a capability trade, not a saving.

### `E5-X2` — Cache or drop `document_discovery_sequence` reads (`declined`)

- **Why declined**: a mutable security anchor (Epoch 2 rule); each
  out-of-lock read fences a separate await in discovery apply.

### `E5-X3` — Drop the transaction around single-read pin validations (`declined`)

- **Why declined**: the transaction keeps the read from seeing another
  adapter's uncommitted rows on the shared SQLite handle.

### `E5-X4` — Reuse the verified path for metadata-document KEK targets (`declined`)

- **Why declined**: the transaction is `READ COMMITTED`; the second walk is a
  currency check, not a repeat.

### `E5-X5` — Throttle the `verified_at` touch (`declined`)

- **Why declined**: it orders citations and reports which bundles are stored.
