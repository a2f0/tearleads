# Container keyring reachability

[`KeyringReachability.tla`](./KeyringReachability.tla) models cold recovery of
one container's KEK history from three immutable rotation artifacts: member
wraps retained per epoch, a write-once bridge from each epoch to its
predecessor, and a sealed keyring of every predecessor key. A poisoned
artifact fails its material-id check and is detected, never silently used, so
integrity is a boolean per artifact. `Members` are the users authorized by
active direct-user or same-organization group grants; organization principals
are not recovery recipients. `Descendants` are child containers whose key
epochs pin the parent epoch current when they were minted.

| Model action or predicate | Production seam |
| --- | --- |
| `RotateSealing` / `Rotate` | a rotation stores its bridge, checked against the signed event by [`computeContainerKekPredecessorBridgeHash`](../../../packages/crypto/src/keying/containerKek/containerKekPredecessor.ts), and a sealed keyring whose length must match its key epoch ([`assertSealedContainerKekKeyringLength`](../../../packages/crypto/src/keying/containerKek/containerKekKeyring.ts)) |
| `Expand` / `Closure` / `LogGroundTruth` / `BoundedSeverance` | [`recover_container_kek_epochs`](../../../packages/core/crates/tearleads-engine/src/sync/proj/projections_logs.rs) walks (in [`recover_logged_keys`](../../../packages/core/crates/tearleads-engine/src/sync/proj/key_log_walk.rs)) the bridge log served by [`runContainerKekLogWorkflow`](../../../packages/api/src/workflows/containers/kekLog.ts) and fetched by [`fetch_container_kek_log`](../../../packages/core/crates/tearleads-engine/src/sync/projections.rs); [`open_container_kek_keyring`](../../../packages/core/crates/tearleads-engine/src/sync/keys/crypto_kek.rs) opens a retained keyring; [`compute_container_kek_material_id`](../../../packages/core/crates/tearleads-engine/src/sync/keys/crypto_kek.rs) checks each recovered key |
| `PersonalRecoverable` / `WrapBackstop` / `HonestSnapshotComplete` | [`recover_logged_keys`](../../../packages/core/crates/tearleads-engine/src/sync/proj/key_log_walk.rs) re-anchors the walk on a retained wrap addressed to this member below a severed bridge, alongside [`unwrap_container_kek_path_for_mutation`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/wraps.rs) |
| `PinChild` / `PinnedEpochVerifiable` / `StrictParentEpochPin` | [`verifyContainerKekState`](../../../packages/crypto/src/keying/containerKek/containerKek.ts) reads the parent epoch a child pins from its signed creation citation, and accepts any pin the parent's retained history covers (#2330); the core decides both ([lineage.rs](../../../packages/core/crates/tearleads-core/src/keying/container/kek/lineage.rs)) |
| `SealWithServedForgery` / `RequiredEpochIds` / `AnchorToSignedLineage` | [`collect_signed_history_epoch_ids`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/wraps_access.rs) scans `containerManifestHistory` across every level in the verified projection, wherever the projection served it, and [`verify_container_kek_keyring_entries_for_seal`](../../../packages/core/crates/tearleads-engine/src/sync/keys/crypto_kek_seal.rs) requires each id it names; [`assert_override_matches_signed_lineage`](../../../packages/core/crates/tearleads-engine/src/sync/keys/crypto_kek_seal.rs) holds a rebuilt override to the same lineage, and every re-sealing rotation enforces that lineage inside [`mint_and_seal_rotated_kek`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/plan_kek_rotate.rs) |

## Served lineage

An honest rotation also seals entries it did not mint: a repair rebuilds them
from the log and server-offered anchors, and every other rotation re-seals the
served keyring. Either may carry a forged entry, an invented epoch id over
server-chosen material, whose material check passes, standing in for a real
epoch id at the same position. The signed manifest lineage names every real
id, so a check that requires those ids refuses the forgery.

Where the lineage arrives is the server's choice for each projection.
`SealWithServedForgery` takes it as a parameter: under the container's own KEK
or under its parent's. An honest server may do either, and
[`collect_signed_history_epoch_ids`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/wraps_access.rs)
scans `containerManifestHistory` across every level in the verified projection.
The anchored walk follows the verified lineage from the head wherever it was
served, so its required ids do not depend on the location and an honest keyring
seals the same either way. A check confined to the KEK's own bucket requires
the real ids only while the server serves them there; moved under the parent,
the bucket is empty and the forged entry passes.

`RotationsSealOnlySignedLineage` holds with the anchored walk. The negative
control `kek-history-anchor-seals-relocated-forgery` sets
`AnchorToSignedLineage = FALSE`, and the violation needs a rotation whose
projection served the lineage under the parent. Restricted to projections served
under the container's own KEK, the same switch violates nothing: the own-bucket
check is enough against an honest placement, and the anchor is what defeats a
relocation.
[`sync_container_crypto_tests.rs`](../../../packages/core/crates/tearleads-engine/src/sync/tests/sync_container_crypto_tests.rs)
exercises the production refusals.

## Registered configuration

[`KeyringReachability.cfg`](./KeyringReachability.cfg) runs four epochs, two
members and one descendant with the production rules. It checks that wraps
address only the members present when their epoch was minted, the log ground
truth, bounded severance, honest snapshot completeness, the wrap backstop,
that an honest server never strands a descendant, and that rotations seal
only the signed lineage. The run explores 4,572,248 generated and 914,952
distinct states.

The control `strict-parent-epoch-pin-strands-descendant` accepts only the
parent's current epoch and violates `HonestServesNeverStranded`: one ancestor
rotation strands every earlier-pinned descendant.

## Boundary

Every current member is assumed to hold the current KEK, and the properties
share `Closure` with the recovery they check. The model does not represent
what a revoked member already knows, so excluding revoked members from
recovery is not a proof that they cannot derive later keys. Signatures, the
material-id commitment and the wraps' cryptography are outside the
abstraction; group key epochs are covered by
[GroupGrantRevocation](./GroupGrantRevocation.md). Writes still demand
current parent pins, and
[InaccessibleIntermediateRepair](./InaccessibleIntermediateRepair.md) covers
who restores them.
