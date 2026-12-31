# Terminal anchors across backup restore

[`TerminalAnchors.tla`](./TerminalAnchors.tla) checks that restoring an older
or independently produced backup preserves every local trust anchor, of three
kinds:

- **immutable** pins, here terminal purge decisions: once set, a pin never
  changes, and a backup carrying a different value is refused;
- **append-only** evidence, here security incidents: a restore only adds;
- **verified** [checkpoints](../../../docs/glossary/sync.md#checkpoint), here
  one of a folder or a group: a restore never changes one, and one always names
  a state that this device has verified itself.

A purge value abstracts the organization, document manifest hash, and purge
event hash; any difference for the same document is a conflict, without an epoch
comparison. A checkpoint is a position (an epoch or version) with the hash
signed at it. Anybody can have written the file, so the checkpoint in it is only
a claim. It refuses no state. This device records it if a state that it verifies
contradicts it.

| Model action or predicate | Production seam |
| --- | --- |
| `ObservePurge` | [`record_document_purge_checkpoint`](../../../packages/core/crates/tearleads-client/src/repos/checkpoints.rs) |
| `ObserveIncident` | [`append_security_incident`](../../../packages/core/crates/tearleads-client/src/repos/incidents.rs) |
| `Verify` | [`advance_access_manifest_checkpoint`](../../../packages/core/crates/tearleads-client/src/repos/checkpoints.rs) and [`advance_principal_policy_checkpoint`](../../../packages/core/crates/tearleads-client/src/repos/principals/principal_policy_checkpoints.rs) |
| `Preflight` | [`preflight_security_anchors`](../../../packages/core/crates/tearleads-engine/src/backup/anchors_reconcile.rs) |
| `Restore` | [`restore_backup_database`](../../../packages/core/crates/tearleads-engine/src/backup/database.rs) repeats the merge in its write transaction |
| `Compatible` / `MergePins` | [`merge_document_purge_checkpoints`](../../../packages/core/crates/tearleads-client/src/backup/anchors_terminal.rs), and the owner column in [`merge_principal_policy_checkpoints`](../../../packages/core/crates/tearleads-client/src/backup/anchors.rs) |
| `RestoredIncidents` | [`merge_security_incidents`](../../../packages/core/crates/tearleads-client/src/backup/anchors_terminal.rs) |
| `claim` and `contradicted` | the table `restored_checkpoints`, and [`compare_with_restored_checkpoints`](../../../packages/core/crates/tearleads-client/src/repos/restored_checkpoints.rs), which records the incident as `RESTORED_CHECKPOINT_CONTRADICTED` |
| `MergeCheckpoint` / `ClaimOf` / `CheckpointsCompatible` | [`merge_access_manifest_checkpoints`](../../../packages/core/crates/tearleads-client/src/backup/anchors.rs) and the pin columns in `merge_principal_policy_checkpoints` |

Every production anchor table is one of the three kinds, except that a
principal checkpoint row also carries its immutable owner;
[`is_security_anchor_table_name`](../../../packages/core/crates/tearleads-client/src/backup/device_tables.rs)
lists them, and
[`merge_all_security_anchors`](../../../packages/core/crates/tearleads-engine/src/backup/anchors_reconcile.rs)
merges each by its kind:

| Table | Kind | Merge |
| --- | --- | --- |
| `document_purge_checkpoints` | immutable | union; a different value for one document is refused |
| `organization_founders` | immutable | union; a different founder is refused |
| `trusted_user_identity_pins` | immutable | union; a different pinned identity is refused, except a verified local `link` or `self` pin keeps its row and skips a conflicting backup `observed` row for the same user or signing key; how a pin was established stays as this device has it, and is `observed` for one that only the file has |
| `organization_observed_identity_pins` | immutable | union per `(identity_trust_domain, organization_id, user_id)`; same-organization key conflict, cross-user key reuse with an unverified global `observed` row, or conflict against a backup-only global `observed` row is refused; rows superseded by a verified `link` or `self` pin in `trusted_user_identity_pins` (matching `user_id` or `signing_key_fingerprint`) are dropped |
| `principal_grant_retirements` | immutable | union of retired grants |
| `security_incidents` | append-only | union under the retention rule below |
| `access_manifest_checkpoints` | verified | stays as it is; another hash at its epoch is refused; a later epoch, or one that only the file has, becomes a claim |
| `principal_policy_checkpoints` | immutable owner, verified pin | stays as it is; another owner, or another hash at its version, is refused; a later version, or one that only the file has, becomes a claim; an unpinned row of the file is left out |
| `transparency_log_pins` | verified | stays as it is; any equal-`treeSize` `logRoot` or `mapRoot` conflict across local and backup `seen`/`witnessed` checkpoints refuses the restore; backup-ahead or backup-only rows are not adopted without trust-manifest and consistency verification |

The model checks one representative of each kind. Some local tables are
deliberately not anchors, because losing them costs only a refetch:
`document_history_checkpoints` holds each document's Loro content snapshot;
`principal_policy_bundles` caches verified bundles;
`principal_history_prefixes`, `principal_history_entries`, and
`principal_history_nodes` hold proof material checked against a private root;
and the
[organization read model](../../../docs/glossary/principals.md#organization-read-model)
is presentation state.

The bounded configuration uses one document, two conflicting purge decisions,
two incidents, and a checkpoint with two positions and two hashes. TLC checks
that purge pins never change once observed, incident evidence never disappears,
checkpoints never regress and only name states that this device has verified,
and a claim that a verified state contradicts is recorded, across any sequence
of observations, verified states, preflights, and restores. The run explores
353,275 distinct states. The implementation regression drives the real SQLite
restore, including backups without either table, independent rows, repeated
observations, and conflicting purge evidence.

`PreserveAnchors = FALSE` replaces the local tables with the backup's instead of
merging them. `RecheckAtCommit = FALSE` uses a stale preflight merge and loses a
decision observed before the write transaction. Registered negative controls
exercise both the purge-pin and incident-evidence properties, as well as the
stale-preflight race; the first of them also restores a backup's older
checkpoint and violates `CheckpointsNeverRegress`. `KeepOwnCheckpoints = FALSE`
takes the later checkpoint of the two, as earlier versions did, and violates
`CheckpointsWereVerified`: a wrong number in a file would then stop an honest
server for good. `RecordContradictions = FALSE` follows a server that contradicts
the file without an incident, and violates `ContradictionsAreRecorded`. A backup
with a different hash at the local checkpoint's position refuses the whole restore.

`Verify` stands for a state that the server gives as its newest. Other verified
states say nothing about how far the server is: one that a device asks for by its
hash, as the pages of an organization's history do, a folder as the proof of a
deletion shows it, or a state that the device held already. Below the claim such
a state is no contradiction and leaves the claim open.

The model does not say that a restored device is safe from an older state. It is
not: a new device that restores a file accepts an older state that the server
shows, and only records that the file knew a later one. A claim whose position
the served history does not show stays until a state shows it.

The model abstracts incident counts and timestamps; implementation tests check
their idempotent maximum-count and enclosing-time-window merge. Deliberate
ledger retention and deletion of the entire local database are outside the
restore invariant. Backup encryption, signature checking, SQL schema parsing,
and blob rollback are also outside this bounded model.

Restore also validates each incident ID against its serialized identity fields,
requires canonical ISO observation timestamps, and applies the ledger's newest
1,000 rows per trust-domain limit after the union. Existing local incidents
keep their places; any remaining capacity is filled with the newest imported
incidents. Timestamp ties use descending incident ID, matching SQLite. These
representation and retention rules are
covered by implementation tests rather than the two-incident abstraction.

Restored incident observations more than five minutes ahead of the restoring
device are refused, so an imported future clock cannot suppress subsequent
incidents indefinitely through retention ordering. Correcting that clock and
retrying restore preserves the evidence without rewriting its timestamps.

Principal-policy organization ownership follows the same immutable union rule: a
principal's type and ID select one organization, which cannot be replaced by an
older backup. In that interpretation the model's document key represents a
principal key and its pin value represents the organization ID. Checkpoint
versions follow the verified kind above. The restore keeps current-only
ownership and rejects conflicting owners before writing. An owner that only the
backup has does not become one that this device knows: it is kept with the claim
about its version, and left out if the backup names no version. Retaining a group
checkpoint without its owner would strand later organization-scoped recovery.
Native SQLite regressions cover restoring an empty or absent owner table,
merging overlapping scopes, conflict refusal, and successful remote-state reset
after restore. Preflight refuses any merged group checkpoint that has no owner,
before changing the database. Ownership is never inferred from display rows or
backfilled from unsigned metadata.
