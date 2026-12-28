# Staged carried descendant container rekeys

[`StagedCarriedRekeys.tla`](./StagedCarriedRekeys.tla) models the additive
scale-up path for carried descendant container rekeys
([#3602](https://github.com/a2f0/tearleads/issues/3602)), complementing
[`InaccessibleIntermediateRepair`](./InaccessibleIntermediateRepair.md) and
[`StagePromotion`](../blob-attachments/StagePromotion.md). When an
organization's owed carried closure exceeds the single-request inline ceiling
(`MAX_ROTATION_CONTAINER_REKEYS = 256`), a rotator opens an uncommitted stage,
uploads signed descendant `container.rekey` requests in bounded chunks
(`MAX_STAGED_CARRIED_REKEYS_CHUNK = 64` up to `MAX_STAGED_CARRIED_REKEYS =
1024`), selectively re-signs any entries whose cited container manifest head,
`principalPolicyRefs`, or `referencedUserDeviceHeads` advanced before commit,
and promotes the entire stage atomically inside the committing container
rotation or principal policy rematerialization transaction.

| Model action or predicate | Production seam |
| --- | --- |
| `OpenStage` / `StageSlots` | [`carriedRekeyStages`](../../../packages/api-shared/src/schema/carriedRekeyStages.ts) persists the stage row with owner, organization, and target-kind binding, parent-first `expectedContainerIds` (1 to 1,024 entries), and `expiresAt` ([`CARRIED_REKEY_STAGE_TTL_MS`](../../../packages/validators/src/util/containerKekKeyringWire.ts)) |
| `UploadOrResignChunk` / `StageIsolatedFromCommitted` | [`carriedRekeyStageEntries`](../../../packages/api-shared/src/schema/carriedRekeyStages.ts) stores chunked signed `ContainerMutationRequest` entries keyed by `stageId` and `containerId` and ordered by unique `seqIndex` without touching committed container or keying tables |
| `CheckStalenessAtPromote` / `ConcurrentAdvanceDescendant` / `ConcurrentAdvanceRefs` | [`carriedRekeyStageEntries`](../../../packages/api-shared/src/schema/carriedRekeyStages.ts) records `expectedPreviousManifestHash`, `referencedPolicyRefs`, and `referencedDeviceHeads` alongside each staged entry so status inspection and promotion reject stale entries until re-signed |
| `PromoteRotation` / `AtomicPromotion` / `RequireCompleteClosure` / `DeleteStageOnPromote` | [`assertGrantedPathsCurrentBelowRotations`](../../../packages/api/src/workflows/containers/mutations/shared/grantedPathCurrency.ts) enforces full closure currency inside the committing transaction of [`runContainerMutationWorkflow`](../../../packages/api/src/workflows/containers/mutations/index.ts) and [`applyPrincipalContainerRematerializations`](../../../packages/api/src/workflows/principals/principalContainerRematerialization.ts); deleting the parent `carried_rekey_stages` row cascades to `carried_rekey_stage_entries` atomically |
| `ExpireStage` / `SweepExpiredStage` / `SweepOnlyExpired` / `AbandonStage` | `carried_rekey_stages_expires_at_idx` on [`carriedRekeyStages`](../../../packages/api-shared/src/schema/carriedRekeyStages.ts) backs bounded deletion of expired uncommitted stages with cascading entry cleanup without touching committed container state |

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
- `OnlyUnexpiredStagePromotes`: expired stages cannot promote.
- `SweepOnlyRemovesExpiredStages`: the expiry sweep deletes only expired
  uncommitted stages.
- `StageConsumedOnce`: a promoted stage row is deleted inside the committing
  transaction and cannot be replayed.
- `StagedRotationEventuallyCommits`: under bounded concurrent churn and expiry,
  an honest rotator converges via chunk upload, selective re-signing, and
  atomic promotion.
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
- `RequireUnexpiredOnPromote = FALSE` violates `OnlyUnexpiredStagePromotes`.
- `SweepOnlyExpired = FALSE` violates `SweepOnlyRemovesExpiredStages`.
- `DeleteStageOnPromote = FALSE` violates `StageConsumedOnce`.

## Boundary

The model abstracts ML-DSA-87 signatures, ML-KEM-1024 ciphertext wrapping,
organization/owner authorization checks, and multi-chunk batch sizing into a
two-descendant chain (`root -> 1 -> 2 -> leaf`) with two stage slots so TLC
checks concurrent stage interleavings, selective re-signing, expiry sweeps, and
replay prevention exhaustively. Cryptographic authorization and whole-path
currency remain covered by
[`InaccessibleIntermediateRepair`](./InaccessibleIntermediateRepair.md) and
[`KeyringReachability`](./KeyringReachability.md).
