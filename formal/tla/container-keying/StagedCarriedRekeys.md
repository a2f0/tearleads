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

This specification lands ahead of the HTTP stage endpoints and uploader for
issue #3602: the schema tables and bounds exist now, while the stage upload,
staleness-check, promotion, and expiry-sweep handlers are planned follow-up
slices.

| Model action or predicate | Production seam |
| --- | --- |
| `OpenStage` / `E1Slots` / `E2Slots` | [`carriedRekeyStages`](../../../packages/api-shared/src/schema/carriedRekeyStages.ts) defines the stage table with owner, organization, and target-kind binding, parent-first `expectedContainerIds` (1 to 1,024 entries), and `expiresAt` ([`CARRIED_REKEY_STAGE_TTL_MS`](../../../packages/validators/src/util/containerKekKeyringWire.ts)); stage creation handler planned under #3602 |
| `UploadOrResignE1` / `UploadOrResignE2` / `StageIsolatedFromCommitted` | [`carriedRekeyStageEntries`](../../../packages/api-shared/src/schema/carriedRekeyStages.ts) defines chunked signed `ContainerMutationRequest` storage keyed by `stageId` and `containerId` and ordered by unique `seqIndex` without touching committed tables; chunk upload handler planned under #3602 |
| `CheckStalenessAtPromote` / `CheckParentChainAtPromote` / `ConcurrentAdvanceDescendant` / `ConcurrentAdvanceRefs` | [`carriedRekeyStageEntries`](../../../packages/api-shared/src/schema/carriedRekeyStages.ts) records `expectedPreviousManifestHash`, `expectedManifestHash`, `expectedKeyEpochId`, `expectedParentContainerId`, `expectedParentManifestHash`, `expectedParentKeyEpochId`, `referencedPolicyRefs`, and `referencedDeviceHeads` so planned status inspection and promotion reject direct or parent-chain staleness until re-signed parent-first |
| `PromoteRotation` / `AtomicPromotion` / `RequireCompleteClosure` / `DeleteStageOnPromote` | [`assertGrantedPathsCurrentBelowRotations`](../../../packages/api/src/workflows/containers/mutations/shared/grantedPathCurrency.ts) enforces full closure currency inside the committing transaction of [`runContainerMutationWorkflow`](../../../packages/api/src/workflows/containers/mutations/index.ts) and [`applyPrincipalContainerRematerializations`](../../../packages/api/src/workflows/principals/principalContainerRematerialization.ts); staged promotion and cascading deletion of `carried_rekey_stages` inside those transactions are planned under #3602 |
| `ExpireStage` / `SweepExpiredStage` / `SweepOnlyExpired` / `AbandonStage` | `carried_rekey_stages_expires_at_idx` on [`carriedRekeyStages`](../../../packages/api-shared/src/schema/carriedRekeyStages.ts) prepares indexed deletion of expired uncommitted stages; expiry sweep and abandon endpoints are planned under #3602 |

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
[`protocolStagedCarriedRekeysNegativeControls.ts`](../../../scripts/protocol/protocolStagedCarriedRekeysNegativeControls.ts)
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
