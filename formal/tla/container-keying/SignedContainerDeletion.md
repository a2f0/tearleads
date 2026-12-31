# Signed container deletion

[`SignedContainerDeletion.tla`](./SignedContainerDeletion.tla) models the
[signed folder deletion](../../../docs/keying-design/signed-container-deletion.md)
of [#4202](https://github.com/a2f0/tearleads/issues/4202). The model decided which
rules a device may apply to a deletion proof before that code was written. The
seams below are the code that each part describes.

A group is granted one leaf folder below one other folder. A device gives the
group a new key, for which it has to rewrite the leaf or leave it out as
deleted. The signer `late` is an admin of the leaf through the folder above and
may lose that access. The signer `other` keeps it.

| Model action or predicate | Production seam |
| --- | --- |
| `AdvancePath` / `RewriteLeaf` | container mutations committed against the current path by [`assertCurrentContainerPath`](../../../packages/api/src/workflows/containers/mutations/shared/manifests.ts); a change of the folder above leaves the leaf as it is |
| `DeleteLeaf` | [`deleteContainerWithExecutor`](../../../packages/api/src/workflows/containers/deleteContainer.ts), which checks the signed event, admin access and emptiness under locks, and keeps the event and the signed states |
| `HonestSync` / `DishonestSync` | [`enforce_container_projection_checkpoint`](../../../packages/core/crates/tearleads-engine/src/sync/steps/policy/step_projection_checkpoints.rs) pins the states on a path |
| `RewriteInChange` | [`plan_group_grants_batch`](../../../packages/core/crates/tearleads-runtime/src/org/groups/commands_remote_org_remat_plan.rs) |
| `HonestLeaveOut` / `DishonestLeaveOut` / `LeftOutOnlyByAnAdmin` | [`query_folders_to_rewrite`](../../../packages/core/crates/tearleads-engine/src/admin/granted_folders.rs), which refuses a folder that is gone without a proof, and [`FolderDeletions`](../../../packages/core/crates/tearleads-engine/src/sync/projections/deletion.rs), which verifies the proof |
| `Signed` | [`verify_container_deletion`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/projection_verify_deletion.rs) |
| `KnownRevokedSince` / `RefuseSignerRevokedSince` | what [`still_allows`](../../../packages/core/crates/tearleads-engine/src/sync/deletions/purge_path.rs) does for a document purge, and what [`compare_deletion`](../../../packages/core/crates/tearleads-engine/src/sync/projections/deletion.rs) must not do: a later state of a folder above is no reason to refuse |
| `grantDropped` | [`livePrincipalContainerGrants`](../../../packages/api/src/workflows/principals/principalContainerGrants.ts) accepts a policy without the grant of a deleted container; [`signer_is_still_admin`](../../../packages/core/crates/tearleads-engine/src/sync/projections/deletion_standing.rs) decides whether the client drops it |
| `BindDeviceStateHash` / `AcceptedProofBindsDeviceState` | [`resolve_signer_pk`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/projection_verify.rs) and [`TrustedUserChainHistory.resolve_device_citation`](../../../packages/core/crates/tearleads-engine/src/sync/runner/executor_chains.rs) bind active device signers to the cited chain state hash instead of falling back to a bare device ID |

## Properties

`HonestServerNeverRefused` and `ChangeCompletes` are the
[no-bricked-device](./NoBrickedDevice.md) half. The change ends although the
folder above changes after the deletion, although the signer loses access, and
although the device's user could not read the leaf when it was deleted. Only the
device's own steps are fair, so no other device ever has to act.

`LeftOutOnlyByAnAdmin` holds with a dishonest server: every folder that is left
out has a deletion signed by an admin at the states it cites.
`RevokedSignerNeedsUnseenLeaf` bounds what a former admin and a dishonest server
can do together: they can hide a live folder only from a device that has seen no
state of it from after the revocation. `DroppedGrantNeedsUnseenRevocation` holds
as well: a device that knows of the revocation leaves the folder out but keeps
the grant, so the user hears of it. `AcceptedProofBindsDeviceState` ensures
every accepted deletion proof binds its device signer to a valid `state_hash`
rather than falling back to a bare `device_id` (#4527). In the model a pinned
state says who has access. A real checkpoint holds only its hash, and the design
treats a device that cannot tell like one that knows of a revocation.

[`SignedContainerDeletion.cfg`](./SignedContainerDeletion.cfg) has an honest
server and explores 14,890 generated and 5,880 distinct states.
[`SignedContainerDeletionAdversary.cfg`](./SignedContainerDeletionAdversary.cfg)
has a dishonest one, checks safety only, and explores 74,614 generated and
20,212 distinct states. Both bound the two folders at three states each.

## Negative controls

Each control flips one constant in
[`protocolSignedContainerDeletionNegativeControls.ts`](../../../scripts/protocol/negative-controls/protocolSignedContainerDeletionNegativeControls.ts):

- `RequireProof = FALSE` violates `LeftOutOnlyByAnAdmin`. This was the rule
  before the client demanded a proof.
- `ServeProofToLaterAdmin = FALSE` violates `HonestServerNeverRefused`: serving
  the proof only to those who could read the folder when it was deleted strands
  an admin of the group who came later.
- `RefuseOlderPath = TRUE` violates `HonestServerNeverRefused`: the folder above
  changes after the deletion, and a deleted folder can never cite the newer
  state.
- `RefuseSignerRevokedSince = TRUE` violates `HonestServerNeverRefused`: the rule
  for document purges is safe there, because a refusal only keeps a local copy.
  Here it would stop every later key change of the group.
- `BindLeafHead = FALSE` and `RefuseCitationRegression = FALSE` each violate
  `RevokedSignerNeedsUnseenLeaf`.
- `KeepUnconfirmedGrant = FALSE` violates `DroppedGrantNeedsUnseenRevocation`.
- `BindDeviceStateHash = FALSE` violates `AcceptedProofBindsDeviceState`:
  falling back to a bare `device_id` lookup without binding the active device to
  its cited `state_hash` lets a forged device state pass verification (#4527).

## Boundary

That the folder was empty stays the server's to enforce, as in
[ContainerDeletion](./ContainerDeletion.md). A current admin who signs a deletion
that the server does not carry out is not distinguished from an honest one. The
model gives `late` no way to forge a later state of the leaf, which is the
residual described in [NoBrickedDevice](./NoBrickedDevice.md). It abstracts
signatures, the history that connects a cited state with a pinned one, group
references on the path, and what happens when a folder that was left out comes
back, which [the renewal of returned
folders](../../../docs/security-guarantees/boundaries.md#deleting-a-folder-takes-an-admins-signature)
covers.
