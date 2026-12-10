# Epoch 5 optimization decisions

Decision log for Performance Epoch 5, opened on 2026-12-10 after 270 commits
on `main` since Epoch 4's final snapshot. No efficiency issue was open and no
`packages/bob-and-alice` scenario was failing, so the queue is the reconciled
output of one bounded combined audit (three protocol slices, three database
slices) at `131ae7e9e`, ranked by where the baseline holds its mass.

- Baseline snapshot: [`000-baseline`](../results/epoch-5/snapshots/000-baseline.json).
- Final snapshot: [`007-final`](../results/epoch-5/snapshots/007-final.json)
  at `7fa33112d`, idle like the baseline: `21` rows improved, none
  regressed. Canary requests `212 -> 197`, canary response bytes `-8.5%`,
  client SQLite statements `82,151 -> 73,983`, scenario requests
  `4,072 -> 3,934`, and the cold 54-folder pull `958.5 -> 398.5` PostgreSQL
  statements, `18 -> 17` serial requests, and `8,931 -> 8,004 ms`. Against
  Epoch 4's final snapshot `22` rows are still regressed (`26` at the
  baseline): what remains is mostly what device chains and signed
  content-key bundles carry on purpose.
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

## Queue

### `E5-P1` — Sign-in probes its device chain head (`shipped`)

- **Proposals**: `PB1`/`PP1` shapes (a) and (b), the freshness half of `PP3`
  (which is `PB3`'s minimal variant), and `DA5` (checkpoint
  `003-device-chain-reads`).
- **Context**: every sign-in on an enrolled install read
  `GET /auth/device-states/:userId` from version `0` and then
  `GET /auth/device-state/keys` (two serial requests, about `20 KB`),
  straight after a registration that authored that state; an add-member
  mutation resolved its target's chain and then refreshed it again before
  signing.
- **Decision**:
  - An enrolled install reads from its checkpoint's version. An unchanged
    head with no links confirms the enrollment with no keys read; a higher
    version takes the full path; a lower version or a vanished chain is a
    rollback; the same version with another hash, or links at an unchanged
    version, is equivocation. Every writer of an enrolled row stores the key
    epochs recovered or authored at its checkpoint, which is what makes the
    skipped keys read sound.
  - The session-issuing `POST /auth/verify` response carries the committed
    head (`userDeviceHead`, optional and additive; a `two_factor_required`
    response carries none), so an unchanged head costs no request. A sign-in
    head behind the stored checkpoint falls back to the probe: another tab
    may have committed and stored a newer checkpoint between the verify and
    the load, and an honest server must not be reported for a rollback.
  - A device-chain read made and verified inside one operation satisfies a
    later `refresh: true` for that chain in the same operation. Rotation,
    revocation, and key-refresh paths stay unscoped.
  - The chain page route reads its head with the page in one statement.
- **Left out**: dropping the add-member refresh outright (`PB3`): a stale
  member envelope fails the commit with `state_conflict` and nothing retries
  it, so a stale cached chain would fail every add. Folding links and key
  envelopes into the verify response (`PP1`'s larger shape): it helps only a
  moved head and adds wrapped key material to the sign-in route.
- **Measured**: personal organization bootstrap `16 -> 14` requests and
  `45,073 -> 25,044` bytes received; canary requests `212 -> 201`;
  exact-head re-reads `11 -> 8`. The cold pull's sign-in does not move: a
  new install adding itself has no checkpoint (see `E5-P3`).

### `E5-P3` — New installs and restarts read less of a device chain (`shipped`)

- **Checkpoint**: `005-device-chain-progress`.
- **Context**: a new install adding itself read its chain and then its key
  envelopes in series before its `PUT /auth/device-state`; the resolver
  persisted only a head checkpoint, so each process read a peer's or its own
  chain in full the first time it needed it (a chain grows about `13 KB` per
  enrollment).
- **Decision**:
  - An install that is not enrolled, and expects a chain, issues the chain
    read and the keys read together. The early keys answer is judged only
    after the chain is verified, and a head that differs between the two
    answers retries as before. An enrolled install whose head moved still
    reads in series: it may turn out removed, and then reads no keys.
  - The verified chain is stored beside its checkpoint
    (`user_device_chain_checkpoints.verified_progress`, local schema step
    `27`, mirrored in the Rust engine), written in the checkpoint's own
    statement and only for a chain verified to that head. On a cache miss the
    resolver restores it and asks the server from the held version, so
    first-read freshness is unchanged.
  - A stored chain is used only if it has the exact shape for the row's user
    and root fingerprints at the checkpoint's version, its head's recomputed
    hash equals the checkpoint's state hash, its active devices and key epoch
    are the ones that head names, and every public key hashes to its recorded
    fingerprint. Its history must also have the shape every verified chain
    has: device ids unique across all devices (the verifier never adds an id
    again), each device added at or before the head and removed after it was
    added and at or before the head, no state hash repeated, and key epochs
    opened in strictly increasing versions from version `1`, none after the
    head (added in review: the first cut bound only active devices and the
    head). Anything else, or a stored chain that refuses links while being
    extended, falls back to a read from genesis whose verdict stands.
  - Backups do not carry it: the table is device-local and a stored chain is
    usable only beside its checkpoint, which backups do not carry either.
- **Left out**: routing the three remaining own-chain readers through the
  resolver. They keep their own page loops and error models, the pairing
  reader has no database row to start from, and the files involved are at
  the source-shape limit.
- **Measured**: cold pull serial requests `18 -> 17`. A second session over
  the same database reads an unchanged chain as one small page where it read
  every link.

### `E5-P4` — Unchanged reconnects skip the memberships read (`shipped`)

- **Proposal**: `PB2`, in a narrower shape than audited (checkpoint
  `006-memberships-revision`).
- **Context**: every interest acknowledgement triggered
  `GET /organization-memberships`, because a connect may have missed an
  `organization_memberships_changed` hint. The refresh feeds four consumers:
  the persisted pauses, the membership listeners, the app's scope record, and
  the shared-group epoch rotation scans of every admin organization. A plain
  skip would have stopped the last one silently.
- **Decision**:
  - A client that holds a list names its revision on `known_containers`: the
    SHA-256 of the rows the list route returns, which the route now returns
    too. Only then does the hub read the revision, in the socket's own
    operation and before authorization, and answer on
    `known_containers_ack`. It is its own statement: tabs of one session may
    share a running authorization query whose snapshot predates a later
    tab's socket.
  - Equal revisions: the client applies the list it holds again through the
    same path, with no request. It reads as before when the revisions
    differ, when it holds none, when the frame has no field, or when the
    hub's read failed. The server never compares or trusts the client's
    value, and old peers ignore the field.
  - Ordering: a socket is routed by user before any message is handled, and
    every user-scoped hint is published after its commit, so a change is in
    the revision or is published to a socket already routed. Removals
    publish no user-scoped hint, before and after: the next connect's
    revision differs. `formal/tla/realtime/MembershipRevision.tla` models
    it, with two negative controls (a read before the socket is routed; a
    comparison against a stale held list).
- **Left out**: restarts, which hold no list. Closing that needs the list
  and revision persisted in client SQLite, or the rows on the frame with a
  guard against applying a frame older than a hint-driven read that already
  landed (the second negative control models that failure).
- **Measured**: reconnect without pending work `4 -> 3` requests; reconnect
  after a peer folder create `7 -> 6`; acknowledgement frame `165 -> 245 B`;
  hub declaration `10` statements unchanged without a revision, `11` with
  one.

### `E5-D1` — Set-load writer-projection and pull reads (`shipped`)

- **Proposals**: `DA1`, `DA2`, `DA4`, and the first half of `DA3`
  (checkpoint `002-api-projection-set-loads`).
- **Context**: both writer-projection batch routes issued `11` statements per
  extra item inside one serial read transaction (`8 + 11n`); sync and pulls
  selected a `sealed_keyring` they never serve; each projected document read
  its head twice; pulls read the same heads before the lock, under it, and
  after it.
- **Decision**:
  - Each per-item read becomes one set read over the batch (at most `32`
    ids), prefetched into the projection context. An item's walk takes the
    held row where the set read found one and otherwise issues its old single
    read, so per-item `403`/`404`/`409` results are what a single request
    returns. No lock is added.
  - The document route walks its items in two passes, so content keys are
    read only for documents the requester may read, and it decides read
    access to the linked containers once per batch, as the container route
    does.
  - Sync and pulls never select the sealed keyring; the writer projection,
    which serves it, reads the full row itself.
  - Head, links, and observation share one statement. Pulls take the rows
    their `FOR SHARE` lock returned and read a document again only when its
    locked hash differs from the hash read before the lock. That is sound
    because link rows are written with their manifest and head in one
    transaction, a replay rewrites identical rows, and both purge paths
    delete the head row in the same transaction.
- **Left out**: KEK targets from held `container_key_epochs` rows (the second
  half of `DA3`). The rows are never updated, but organization purge deletes
  them and can commit while a reader holds one.
- **Measured**: cold `54`-folder pull `958.5 -> 399.5` PostgreSQL statements
  and `8.35 MB -> 7.78 MB` returned; statements for `8` items equal those for
  `1` (`18`, `20` on PostgreSQL) where they were `96` and `117`; scenario API
  statements `99,731 -> 97,515`. The sealed keyring is a few hundred bytes
  per rotated epoch, so it does not explain the fresh-reader byte growth
  since Epoch 4 that the audit suspected.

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

### `E5-D3` — Client read models and keying reads (`shipped`)

- **Proposals**: `DS2`, `DS3`, `DS5`, `DK1`, `DK3` (checkpoint
  `004-client-read-models`).
- **Decision**:
  - The recovery summary is one `UNION ALL` statement with an arm per source
    (`4 -> 1` per refresh, and one snapshot where it was four). Past the
    SQLite bind budget, at roughly `245` accessible organizations, it reads
    arm by arm as before.
  - The container item window and the sidebar window run the page first and
    count only when the page is full, empty at a non-zero offset, or the
    limit is zero. A short first page is one statement. An empty page past
    the end is now two where it was one; none occurs in the canaries. No
    window function: the native VFS allows no temp files.
  - Key-envelope candidates are one `UNION ALL` of five ordered, limited arms
    per fingerprint, each still a `SEARCH` on its fingerprint index (a plan
    test pins that).
  - `listPendingMoveIntents` is one statement with no transaction, but keeps
    the mutation lock: an enqueue upserts the intent, deletes its old link
    targets, and inserts new ones, and an unlocked read between those would
    replay a half-written intent. Discovery `stage` and `acknowledge` skip
    `BEGIN`/`COMMIT` when exactly one write runs; their rows are untrusted
    hints, not anchors.
  - An advance drops a policy pin whose stored owner, version, and state hash
    all equal the pending head, inside the `BEGIN IMMEDIATE` that read it,
    and the policy-pin write moves ahead of the access-checkpoint write so no
    write falls between the read and the skip. Nothing reads the pin's
    `updated_at`; the Rust backup merge decides by owner, version, and hash.
- **Measured**: canary client SQLite statements `78,978 -> 73,750`,
  transaction controls `9,744 -> 9,028`; scenario client statements
  `229,534 -> 218,665`.

### `E5-P5` — Closing ratchet (`shipped`, `#3846`)

- **Method**: each canary file `40` times (`15` idle, `15` beside four `yes`
  processes, `10` beside sixteen), each ceiling lowered only to the highest
  count seen, documented orderings kept.
- **Decision**: request ceilings lowered on the group-mutation, folder,
  Admins, and bootstrap canaries, including routes no slice of this pass
  owned (an unlink still allowed the two requests of a rotation preflight
  removed in `#3615`); every API statement budget made equal to its
  measurement on PGlite and PostgreSQL. One ceiling rises: the
  settled-restart response bytes, by the `57` bytes of the membership
  list's new `revision` (`E5-P4`), which had eaten a documented margin.
- **Left for an owner**: the root-share fixture's ceiling (`41` against a
  maximum of `34`). Its count falls under load (`26` to `34` beside sixteen
  `yes`) across four routes, and no comment says why.

## Open: argument not closed or decision needed

### `E5-O1` — Directory currency on an operation's first request (`PP2`, `open`)

- **Would save**: the per-operation discovery read (`18` canary and `282`
  scenario requests, one serial round trip ahead of each write).
- **Why not this pass**: not traced whether every write route cites the
  directory head; `PrincipalRecoveryReuse.tla` binds the recovery memo to a
  hint epoch observed before the reads and needs a variant for first-request
  observation.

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

### `E5-O6` — Cite held content-key bundles (`PK1`, `open`)

- **Would save**: about `10 KB` per warm document projection read (a signed
  content-key bundle the client already verified).
- **Why not this pass**: the safety argument closed (the server alone picks
  the latest bundle and substitutes a held marker only for an exact digest;
  the client re-verifies a refilled bundle on every use and refetches
  uncited when a refill fails), but the response shape cannot be additive on
  the document route, where every measured redelivery is. Replacing the
  bundle with a union or adding a third `results` alternative both fail the
  OpenAPI compatibility gate (`response-property-any-of-added`), and a
  flag-day ignore entry needs a tracking issue and an owner's ruling.
- **Notes for whoever picks it up**: a plain SHA-256 over canonical JSON
  avoids a new hash domain in the Rust core; held content-key rows need
  their own cap beside the `1,024`-row bundle bound; a pane's authored
  bundles must be stored too, or only reads of received bundles shrink.

### `E5-O7` — A listing evicts a projection that is still current (`open`)

- **Would save**: one document projection read (`15` to `38 KB`) when a
  container listing arrives between two reads of the same metadata document.
- **Evidence**: in the sharing canary the two reads returned the same
  document manifest hash, container leaf manifest hash, and content-key
  epoch; `evictWriterProjectionsCiting` fires whenever the stored container
  record differs from the listing.
- **Why not this pass**: it changes an eviction path, which was out of the
  slice's bounds; nobody has yet stated which listing differences can leave
  a cached projection stale.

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

### `E5-X6` — Projection reads with a signal skip the cache (`PK2`, `refuted`)

- **Proposal**: a document projection read that carries an abort signal
  bypasses the shared cache, so attachment hydration reads a document twice.
- **Why refuted**: a stack probe found no read in the canaries that carries a
  signal (only the CLI's seed verification passes one), and the hydration
  read already hits the shared cache. The two back-to-back reads the audit
  paired are the discovery head fetch of one document and the sync
  projection of another; the real repeat is `E5-O7`.
