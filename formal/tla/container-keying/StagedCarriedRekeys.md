# Staged carried descendant container rekeys

[`StagedCarriedRekeys.tla`](./StagedCarriedRekeys.tla) models the additive
scale-up path for carried descendant container rekeys
([#3602](https://github.com/a2f0/tearleads/issues/3602)), complementing
[`InaccessibleIntermediateRepair`](./InaccessibleIntermediateRepair.md) and
[`StagePromotion`](../blob-attachments/StagePromotion.md). When an
organization's owed carried closure exceeds the single-request inline ceiling
(`MAX_ROTATION_CONTAINER_REKEYS = 256`), a rotator opens an uncommitted stage,
uploads signed descendant `container.rekey` requests in bounded parent-first
chunks (`MAX_STAGED_CARRIED_REKEYS_CHUNK = 64` up to `MAX_STAGED_CARRIED_REKEYS
= 1024`), re-signs any entries invalidated by concurrent manifest,
principal-policy, or user-device-head advances together with their staged
descendants (since each child cites its parent's speculative new manifest hash
and key epoch in `previousContainerPathRefs` and `parentKekRef`), and promotes
the entire stage atomically inside the committing container rotation or
principal policy rematerialization transaction.

This specification maps directly onto the schema tables, stage lifecycle
endpoints, staleness verification, promotion hooks, expiry sweep, 1,024
organization structural carry cap
([`assertOrganizationCarriedRekeyCap`](../../../packages/api/src/workflows/containers/mutations/shared/carriedRekeyCap.ts)),
and Rust client staged uploaders
([`submit_staged_rotation_carrying_descendants`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/carried_rekey_stages_submit.rs),
[`step_repair_staged.rs`](../../../packages/core/crates/tearleads-engine/src/sync/steps/repair/step_repair_staged.rs),
[`submit_with_carried_rekeys`](../../../packages/core/crates/tearleads-engine/src/admin/rotation/personal_org_rotation_staged.rs),
and
[`submit_staged_group_commit`](../../../packages/core/crates/tearleads-runtime/src/org/groups/commands_remote_org_remat_staged.rs))
for issue #3602.

| Model action or predicate | Production seam |
| --- | --- |
| `OpenStage` / `E1Slots` / `E2Slots` | [`createCarriedRekeyStageWorkflow`](../../../packages/api/src/workflows/containers/carriedRekeyStages/lifecycle.ts) inserts into [`carriedRekeyStages`](../../../packages/api-shared/src/schema/carriedRekeyStages.ts) with owner, organization, and target-kind binding, parent-first `expectedContainerIds` (1 to 1,024 entries), per-organization active stage cap, and [`CARRIED_REKEY_STAGE_TTL_MS`](../../../packages/validators/src/util/containerKekKeyringWire.ts) |
| `UploadOrResignE1` / `UploadOrResignE2` / `StageIsolatedFromCommitted` | [`uploadCarriedRekeyStageChunkWorkflow`](../../../packages/api/src/workflows/containers/carriedRekeyStages/lifecycle.ts) upserts bounded chunks into [`carriedRekeyStageEntries`](../../../packages/api-shared/src/schema/carriedRekeyStages.ts) keyed by `stageId` and `containerId` with unique `seqIndex` without touching committed tables |
| `CheckStalenessAtPromote` / `CheckParentChainAtPromote` / `ConcurrentAdvanceDescendant` / `ConcurrentAdvanceRefs` | [`computeStaleStageContainerIds`](../../../packages/api/src/workflows/containers/carriedRekeyStages/staleness.ts) checks `expectedPreviousManifestHash`, `expectedManifestHash`, `expectedKeyEpochId`, `expectedParentContainerId`, `expectedParentManifestHash`, `expectedParentKeyEpochId`, `referencedPolicyRefs`, and `referencedDeviceHeads` on status inspection and promotion, cascading parent-chain staleness parent-first |
| `PromoteRotation` / `AtomicPromotion` / `RequireCompleteClosure` / `DeleteStageOnPromote` | [`promoteStagedCarriedRekeysForRotationInTransaction`](../../../packages/api/src/workflows/containers/carriedRekeyStages/promoteRotation.ts) and [`promoteStagedCarriedRekeysForPrincipalPolicyInTransaction`](../../../packages/api/src/workflows/containers/carriedRekeyStages/promotePrincipalPolicy.ts) stream-promote complete fresh stages and delete `carried_rekey_stages` inside the committing transactions of [`runContainerMutationWorkflow`](../../../packages/api/src/workflows/containers/mutations/index.ts) and [`applyPrincipalContainerRematerializations`](../../../packages/api/src/workflows/principals/principalContainerRematerialization.ts), followed by [`assertGrantedPathsCurrentBelowRotations`](../../../packages/api/src/workflows/containers/mutations/shared/grantedPathCurrency.ts) |
| `ExpireStage` / `SweepExpiredStage` / `SweepOnlyExpired` / `AbandonStage` | [`cleanupExpiredCarriedRekeyStagesWorkflow`](../../../packages/api/src/workflows/containers/carriedRekeyStages/cleanup.ts) sweeps expired stages with skip-locked row locks, and [`abandonCarriedRekeyStageWorkflow`](../../../packages/api/src/workflows/containers/carriedRekeyStages/cleanup.ts) deletes owned stages immediately |

## Properties

- `GrantedPathNeverStranded`: every committed rotation leaves every owed
  descendant pinned to its parent's current epoch, preserving
  [`InaccessibleIntermediateRepair`](./InaccessibleIntermediateRepair.md)
  unconditionally.
- `UncommittedStageInvisible`: chunk uploads never mutate committed container
  epochs or pins before promotion.
- `NoStaleEntryCommitted`: promotion never commits a staged entry whose cited
  container manifest head, principal policy head, or user device-state head
  advanced before commit.
- `NoStaleChildParentCitation`: promotion never commits a staged child entry
  citing a superseded speculative parent manifest hash or key epoch after its
  staged parent was re-signed.
- `OnlyUnexpiredStagePromotes`: expired stages cannot promote.
- `SweepOnlyRemovesExpiredStages`: the expiry sweep deletes only expired
  uncommitted stages.
- `StageConsumedOnce`: a promoted stage row is deleted inside the committing
  transaction and cannot be replayed.
- `StagedRotationEventuallyCommits`: under bounded concurrent churn and expiry,
  an honest rotator converges via parent-first chunk upload, cascading
  re-signing of stale entries and their staged descendants, and atomic
  promotion.
- `ExpiredStagesEventuallySwept`: every expired open stage is eventually
  removed by the sweep.

## Negative controls

Each control in
[`protocolStagedCarriedRekeysNegativeControls.ts`](../../../scripts/protocol/negative-controls/protocolStagedCarriedRekeysNegativeControls.ts)
disables one guard and requires its named violation:

- `StageIsolatedFromCommitted = FALSE` violates `UncommittedStageInvisible`.
- `AtomicPromotion = FALSE` violates `GrantedPathNeverStranded`.
- `RequireCompleteClosure = FALSE` violates `GrantedPathNeverStranded`.
- `CheckStalenessAtPromote = FALSE` violates `NoStaleEntryCommitted`.
- `CheckParentChainAtPromote = FALSE` violates `NoStaleChildParentCitation`.
- `RequireUnexpiredOnPromote = FALSE` violates `OnlyUnexpiredStagePromotes`.
- `SweepOnlyExpired = FALSE` violates `SweepOnlyRemovesExpiredStages`.
- `DeleteStageOnPromote = FALSE` violates `StageConsumedOnce`.

## Boundary

The model abstracts ML-DSA-87 signatures, ML-KEM-1024 ciphertext wrapping,
organization/owner authorization checks, and multi-chunk batch sizing into a
two-descendant chain (`root -> 1 -> 2 -> leaf`) with two stage slots so TLC
checks concurrent stage interleavings, parent-first cascading re-signing,
expiry sweeps, and replay prevention exhaustively. Cryptographic authorization
and whole-path currency remain covered by
[`InaccessibleIntermediateRepair`](./InaccessibleIntermediateRepair.md) and
[`KeyringReachability`](./KeyringReachability.md).
