# Settled decisions from prior epochs (`Epoch 2` and `Epoch 3`)

Standing architectural and security constraints established during Epoch 2 and
Epoch 3 that remain binding on future optimization passes unless the underlying
system model changes.

## Protocol & sync invariants

### `PD-01` — Separate read-only vs. write-planning policy warmers (`shipped`)

- **Ruling**: Read-only paths (document pulls with `pendingUpdates.length === 0`,
  writer-projection hydration, verification warmers) pass
  `preferLocalCurrent: true` so locally stored current principal policies skip
  redundant `GET /principals/organization/:id/policy` and
  `GET /principals/history` round trips. Write-planning paths (share, move,
  create, link, unlink, write-bearing syncs, standalone ancestor rekeys) keep
  fresh online policy checks unless scoped to a single `PrincipalPolicyOperation`.
- **Why**: Compare-and-swap mutations against stale local policy heads fail
  with unhandled `409 principal_policy_stale` or stale pre-flight `403`s.

### `PD-02` — Heads-only launch probe without durable watermark (`shipped`)

- **Ruling**: Do not persist a durable watermark for the one-shot launch
  `initialDocumentProbe` (`POST /containers/documents/query`). Instead, keep
  its response heads-only (`probeOnly: true`) so settled reloads pay ~`24 KB`
  across `2` requests rather than `71 KB`.
- **Why**: A device restored from an older local backup with a non-null durable
  watermark would silently miss documents created before that watermark in
  containers whose server row did not advance after the backup.

### `PD-03` — Subtree-root realtime interest declaration (`shipped`)

- **Ruling**: Clients declare subtree roots on WebSocket connect rather than
  enumerating every descendant container id, bounding steady-state hub
  authorization to `10` PostgreSQL statements (`~115 KB` returned) at `100`
  folders.
- **Why**: Per-container interest declarations scaled linearly in hub CPU,
  hibernation snapshot size, and event-loop stall duration (#3272).

### `PD-04` — History-invariant KEK level digests (`shipped`)

- **Ruling**: Hash `ContainerKekLevel` stubs independently of
  `containerManifestHistory` so authored KEK levels match wire citations and
  adopt updated manifest history without re-downloading unchanged KEKs.
- **Why**: Non-lineage citation widening would have weakened pending-move
  lineage checks while missing KEKs authored locally before history advanced.

## Client SQLite invariants

### `PD-05` — Cross-tab-safe SQLite read caching only (`shipped`)

- **Ruling**: Web runtimes share one SQLite database across tabs and worker
  adapters. Connection-scoped in-memory caches on `createExecSql` handles may
  cache **only** positive reads of immutable or content-addressed rows
  (`trusted_user_identity_pins` after `assertCurrent` and provenance-upgrade
  checks, `principal_history_entries` and `principal_history_nodes` re-verified
  against `indexRootHash`, and `organization_founders`).
- **Declined**: Never cache mutable security anchors
  (`principal_policy_checkpoints`, `access_manifest_checkpoints`,
  `document_discovery_sequence`) or mutable recovery state across statements
  without cross-tab invalidation.

## API PostgreSQL invariants

### `PD-06` — Track PostgreSQL `bytesReturned` alongside statement counts (`shipped`)

- **Ruling**: Every scaled probe (`perf:reload`, `perf:realtime`,
  `perf:rotations`, `perf:hydration`) and epoch scorecard tracks PostgreSQL wire
  `bytesReturned` beside statement counts.
- **Why**: Epoch 3 caught a signer memoization change that cut `7` statements
  per registration while widening every write transaction's identity `SELECT`
  by an unread ML-DSA public key (`+2,318 B` across `10` hub statements).
  Statement counts alone cannot detect row-width regressions.

### `PD-07` — Preserve concurrent startup race headroom in canary ceilings (`capability-trade`)

- **Ruling**: Ratchet deterministic policy, history, and projection ceilings to
  exact counts, after sampling under CPU load, while retaining documented `+1`
  request headroom where startup concurrency (such as UI Explorer mount vs.
  background `initialDocumentProbe` in `PaneRestartRequestVolume`) genuinely
  permits two valid orderings on slower Linux CI runners.
