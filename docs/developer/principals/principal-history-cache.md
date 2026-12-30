# Principal-history cache retention

What the engine keeps of the [histories that it
saves](principal-history-recovery.md#what-is-saved), and what it removes.

- **One history for each [principal](../../glossary/principals.md#principal).**
  Its head, its signed entries and the nodes of its index are saved, and an
  older history never replaces a newer one
  ([`principal_history_stages.rs`](../../../packages/core/crates/tearleads-client/src/repos/principal_history_stages.rs)).
- **Signed entries** are never removed by normal retention.
- **Nodes of the index** are counted by what refers to them. Each newer history
  gives up the root before it, and up to 64 nodes that nothing refers to any
  more are removed. More of them go with later histories
  ([`principal_history_retention.rs`](../../../packages/core/crates/tearleads-client/src/repos/principal_history_retention.rs)).
  The counts prove nothing: a wrong one keeps a node too long or loses it, and
  an entry that the index cannot prove is read from the server again.
- **Policies** are saved with all of their earlier states, and a newer policy
  leaves the one before it in place
  ([`principal_policy.rs`](../../../packages/core/crates/tearleads-client/src/repos/principal_policy.rs)).
- **[Checkpoints](../../glossary/sync.md#checkpoint)** always stay.

The saved histories of a principal therefore grow with its versions. Three
things remove them and keep the checkpoints: **Rebuild Sync State** clears them
across local storage (via `syncRefreshRootLane` with
`clearPrincipalPolicyCaches`;
[`principal_key_archive.rs`](../../../packages/core/crates/tearleads-client/src/repos/principal_key_archive.rs)),
the [recovery of a purged
organization](../billing/billing-purge-recovery.md) deletes them for that
[organization](../../glossary/principals.md#organization)
([`remote_reset_clear.rs`](../../../packages/core/crates/tearleads-engine/src/sync/transport/remote_reset_clear.rs)),
and a [restored
backup](../../backup-and-restore.md#what-a-restore-does-not-take-from-the-file)
starts without any.

The legacy `principal_key_envelope_archive` table is retained in the schema for
database compatibility and cleared on Rebuild Sync State / organization recovery,
but its write and lookup helpers were removed; `principal_history_stages` is
only written when an explicit `stage_id` is passed (current production callers
pass `None`). See [functions that nothing
calls](../audits/engine-uncalled-functions.md#settled-and-removed).
