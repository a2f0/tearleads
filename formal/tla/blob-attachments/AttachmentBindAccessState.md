# Attachment bind access-state concurrency

[`AttachmentBindAccessState.tla`](./AttachmentBindAccessState.tla) models an
attachment upload whose container manifest heads, document link-set manifest
head, or linked container KEK targets advance between staging and binding — for
example, when an administrator adds a member to a group and recites the
container mid-upload. Because staged bytes are encrypted under the blob's random
content key (independent of container KEKs), a refused bind rolls back leaving
the completed stage intact; the uploader evicts its cached writer projection,
re-wraps the same content key to the current container KEK targets, drops any
carried initial `documentSync` (signed against the old access state), re-signs
the bind event and write header, and retries without re-uploading ciphertext
bytes.

| Model action or predicate | Production seam |
| --- | --- |
| `Plan` | [`resolveBlobAttachmentAccessMaterialWithRetry`](../../../packages/client-sdk/src/workflows/blobs/upload/accessMaterial.ts) resolves the writer projection, wraps the content key to verified container KEK targets, and computes target and access manifest hashes |
| `Stage` | [`stageMultipartBlobAttachment`](../../../packages/client-sdk/src/workflows/blobs/upload/multipartUpload.ts) opens one multipart stage and uploads the DEK-encrypted parts once |
| `Bind` | [`runBindBlobAttachmentWorkflow`](../../../packages/api/src/workflows/blobs/mutations/bind.ts) verifies the signed bind, authorization proof, KEK targets, and write header inside one database transaction |
| `ServerChecksAccessEpoch` | [`verifyAttachmentAuthorizationProof`](../../../packages/api/src/workflows/blobs/mutations/authorization.ts), [`lockAttachmentAuthorizationForShare`](../../../packages/api/src/workflows/blobs/mutations/authorization.ts), [`assertSubmittedTargetsMatchCurrent`](../../../packages/api/src/access/shared/internal/blobContentKeyTargets.ts), and [`toMutationError`](../../../packages/api/src/workflows/blobs/mutations/errors.ts) refuse stale container heads, document manifests, or KEK target sets with `attachment_access_state_stale` |
| `ServerChecksWriterAuth` | [`verifyAttachmentBindingEvent`](../../../packages/crypto/src/keying/documentAccess/attachmentAccessEvent.ts) rejects writers whose active authorization was revoked |
| `KeepStageOnRefusal` | [`promoteStagedBlobIfPresent`](../../../packages/api/src/workflows/blobs/mutations/persistence.ts) deletes the stage row only inside the bind transaction, so any rolled-back refusal leaves the completed stage intact |
| `ClientReplansOnStale` | [`isAttachmentAccessStateStale`](../../../packages/client-sdk/src/data/blobs/attachments/responses.ts) and [`classifyBindRefusal`](../../../packages/client-sdk/src/workflows/blobs/upload/bindAtDocumentVersion.ts) classify `attachment_access_state_stale` as retryable up to `MAX_ACCESS_STATE_REFRESHES` |
| `Replan` / `ClientReusesStage` | [`refreshMaterialForStagedBind`](../../../packages/client-sdk/src/workflows/blobs/upload/index.ts) evicts the stale projection via `evictDocumentWriterProjection`, re-wraps the same content key, asserts unchanged organization, and re-signs against the kept stage without calling `stageMultipartBlobAttachment` again |
| `ClientDropsCarriedSyncOnReplan` | [`stageAndBindBlobAttachment`](../../../packages/client-sdk/src/workflows/blobs/upload/index.ts) drops carried `documentSync` after the first attempt so its queued update syncs on its own against the fresh projection |
| `RotateAccess` | [`runReciteContainerWorkflow`](../../../packages/api/src/workflows/containers/mutations/reciteContainer.ts) and [`runCommitOrganizationGroupPolicyWorkflow`](../../../packages/api/src/workflows/principals/commitOrganizationGroupPolicy.ts) advance container access heads concurrently |
| `RevokeWriter` | [`loadPrincipalPoliciesForContainerPaths`](../../../packages/api/src/workflows/principals/principalPolicyProjection.ts) loads active principal policies so authority revocation is enforced even at the current container head |
| `ExpireStage` | [`cleanupExpiredBlobStages`](../../../packages/api/src/services/blobs/multipartStage.ts) expires stages past their lifetime |

## Properties

- `BoundTargetsMatchCommittedEpoch`: no binding commits with stale container KEK
  targets, stale manifest heads, or a stale carried `documentSync`.
- `BoundOnlyWhileAuthorized`: a writer whose authorization was revoked before
  commit never binds, even after staging.
- `StageReusedWithoutReupload`: stale-access replans never open a second
  multipart stage (`stagesOpened <= 1`).
- `PromotedStageMatchesBound`: a refused stale-access bind never consumes the
  stage, and a committed bind always consumes it.
- `UploadSettles` and `AuthorizedUnexpiredUploadBinds`: under fairness solely on
  the uploader's own steps (`Plan`, `Stage`, `Bind`, `Replan`), finitely many
  concurrent access-state rotations never stall or fail an authorized upload
  whose stage has not expired.

## Bounds and abstraction boundary

The finite configuration bounds `MaxRotations = 2` and `MaxStages = 2`,
exploring both plain uploads and uploads carrying an initial `documentSync`,
with and without revoking rotations and stage expiry. Production bounds
immediate access-state refreshes to `MAX_ACCESS_STATE_REFRESHES = 3` per upload
or detach call; the model abstracts that retry cap as unbounded over finitely
many rotations. Document content version conflicts and cursor handling are
modeled separately in
[AttachmentBindDocumentVersion](./AttachmentBindDocumentVersion.md), and
server-side object-store promotion and expiry cleanup in
[StagePromotion](./StagePromotion.md).

## Negative controls and regressions

Six negative controls in
[`protocolAttachmentAccessNegativeControls.ts`](../../../scripts/protocol/protocolAttachmentAccessNegativeControls.ts)
disable one guard each:

- `bind-access-skips-epoch-check` (`ServerChecksAccessEpoch = FALSE`) violates
  `BoundTargetsMatchCommittedEpoch`.
- `bind-access-skips-writer-auth` (`ServerChecksWriterAuth = FALSE`) violates
  `BoundOnlyWhileAuthorized`.
- `bind-access-consumes-stage-on-refusal` (`KeepStageOnRefusal = FALSE`)
  violates `PromotedStageMatchesBound`.
- `bind-access-does-not-replan` (`ClientReplansOnStale = FALSE`) violates
  `AuthorizedUnexpiredUploadBinds`, reproducing a failed upload when container
  access state rotates mid-upload.
- `bind-access-reopens-stage-on-replan` (`ClientReusesStage = FALSE`) violates
  `StageReusedWithoutReupload`.
- `bind-access-keeps-stale-carried-sync`
  (`ClientDropsCarriedSyncOnReplan = FALSE`) violates `UploadSettles`, proving
  re-sending a carried `documentSync` signed against the old epoch loops forever.

The SDK regressions in
[`uploadAccessStateStale.test.ts`](../../../packages/client-sdk/src/workflows/blobs/upload/uploadAccessStateStale.test.ts)
cover stage reuse, dropping carried `documentSync`, bounded retry exhaustion,
cross-organization refresh refusal, and stale-access detach retry. The end-to-end
API integration test in
[`bindAccessStateStale.integration.test.ts`](../../../packages/api/src/services/blobs/bindAccessStateStale.integration.test.ts)
recites the root container between multipart staging and attachment binding and
proves recovery with one stage initiation, plaintext decryption, and symmetric
detach recovery.
