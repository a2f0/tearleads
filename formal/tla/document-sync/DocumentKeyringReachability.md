# Document Keyring Reachability And Cross-Boundary Wrapping

[`DocumentKeyringReachability.tla`](./DocumentKeyringReachability.tla) models
document content-key rotation without mandatory rotation baselines
([#3588](https://github.com/a2f0/tearleads/issues/3588), decisions C1 and 2B):
each new content-key epoch seals its predecessor DEK in an immutable bridge and
all prior DEKs in a fixed-width sealed DEK keyring, wraps the new DEK to every
linked container's verified `containerKeyPublicKey` via ML-KEM-1024, and signs
the bundle with the rotating device's ML-DSA-87 key.

Two folders (`A` and `B`) share one linked document. Alice has access only to
folder `A` and Bob only to folder `B`: no member spans both folders. Under the
target `#3588` protocol, an honest rotator holding only one folder's KEK
rotates the document independently by wrapping the new DEK to both folders'
verified `containerKeyPublicKey`s, provided ancestor revocations keep
multi-linked folders current. Readers verify every unwrapped DEK against its
epoch's stored `contentKeyCommitment`, fall back to historical folder wraps
(`UseWrapBackstop`) if a dishonest rotator poisoned a bridge or keyring, and
repair poisoned keyrings on their next honest rotation.

## Production Mapping

| Model action or predicate | Production seam |
| --- | --- |
| `CrossBoundaryRotate` / `CanWrapTarget` | [`wrapContentKeyToContainerPublicKey`](../../../packages/crypto/src/envelopes/mlKemContentKeyEnvelope.ts), [`resolve_verified_wrap_targets`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_heads_parse.rs), [`resolveDocumentWriterProjectionWithoutPolicyEvidence`](../../../packages/api/src/workflows/documents/writerProjection.ts), [`signDocumentContentKeyBundle`](../../../packages/crypto/src/keying/documentContentKey/documentContentKeyBundle.ts), [`verifyDocumentContentKeyBundle`](../../../packages/crypto/src/keying/documentContentKey/documentContentKeyBundle.ts), and [`verify_content_key_bundle`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/projection_verify_doc.rs) |
| `RequireFolderPathCurrent` | [`assert_linked_folder_keys_current`](../../../packages/core/crates/tearleads-engine/src/sync/folders/folder_key_currency.rs) for every linked folder, also one known only by its public path, [`mutate_document_link_set`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_link_set.rs), which reads the document again if reading or renewing the target folder has shown this device a later state of a linked folder, [`verify_document_writer_projection`](../../../packages/core/crates/tearleads-engine/src/sync/mutations/projection_verify_doc.rs) (`verify_linked_container_public_path`), and [`resolve_verified_wrap_targets`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_heads_parse.rs) |
| `bridgeIntact` | [`createDocumentContentKeyPredecessorBridge`](../../../packages/crypto/src/keying/documentContentKey/documentContentKeyPredecessor.ts), [`unwrapDocumentContentKeyPredecessorBridge`](../../../packages/crypto/src/keying/documentContentKey/documentContentKeyPredecessor.ts), [`seal_document_dek_predecessor_bridge`](../../../packages/core/crates/tearleads-engine/src/sync/keys/crypto_dek_seal.rs), and [`seal_and_sign_healed_bundle`](../../../packages/core/crates/tearleads-engine/src/sync/documents/document_stale_heal_seal.rs) |
| `keyringHonest` | [`sealDocumentContentKeyKeyring`](../../../packages/crypto/src/keying/documentContentKey/documentContentKeyKeyring.ts), [`openDocumentContentKeyKeyring`](../../../packages/crypto/src/keying/documentContentKey/documentContentKeyKeyring.ts), [`assertSealedDocumentContentKeyKeyringLength`](../../../packages/crypto/src/keying/documentContentKey/documentContentKeyKeyring.ts), [`seal_document_dek_keyring`](../../../packages/core/crates/tearleads-engine/src/sync/keys/crypto_dek_seal.rs), and [`open_document_dek_keyring`](../../../packages/core/crates/tearleads-engine/src/sync/keys/crypto_dek.rs) |
| `CheckCommitment` / `ReaderOpen` | [`deriveDocumentContentKeyCommitment`](../../../packages/crypto/src/keying/documentContentKey/documentContentKeyCommitment.ts), [`assertDocumentContentKeyMatchesCommitment`](../../../packages/crypto/src/keying/documentContentKey/documentContentKeyCommitment.ts), [`verifyDocumentContentKeyKeyringEntry`](../../../packages/crypto/src/keying/documentContentKey/documentContentKeyKeyring.ts), [`open_document_dek_keyring`](../../../packages/core/crates/tearleads-engine/src/sync/keys/crypto_dek.rs), and [`begin_dek_recovery`](../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_pull_dek.rs) |
| `HeldFromWraps` / `UseWrapBackstop` / `Recoverable` | [`unwrapContentKeyFromContainerKek`](../../../packages/crypto/src/envelopes/mlKemContentKeyEnvelope.ts), [`createDocumentDekLogRoute`](../../../packages/api/src/routes/documents/dekLog.ts), [`recover_document_dek_epochs`](../../../packages/core/crates/tearleads-engine/src/sync/proj/projections_logs.rs), which walks the log in [`recover_logged_keys`](../../../packages/core/crates/tearleads-engine/src/sync/proj/key_log_walk.rs), and [`finalize_dek_log_recovery`](../../../packages/core/crates/tearleads-engine/src/sync/steps/doc/step_doc_pull_dek.rs) |

## Registered configurations

Two configurations check four epochs, two isolated folders (`A` and `B`), and
two single-folder members (`alice` and `bob`):

- [`DocumentKeyringReachability.cfg`](./DocumentKeyringReachability.cfg) enables
  all five protocol rules (`AllowPublicKeyCrossLinkWrap`,
  `CarryMultiLinkedFolders`, `RequireFolderPathCurrent`, `CheckCommitment`,
  `UseWrapBackstop`) and checks that:
  - no rotation wraps a fresh DEK to a stale co-linked folder (`NoRevokedLeak`);
  - no reader accepts key material that fails its epoch commitment
    (`NoBadKeyAccepted`);
  - ancestor revocations keep multi-linked folders current
    (`MultiLinkedFoldersStayCurrent`);
  - a single-folder writer holding the current DEK and full history has an
    honest cross-boundary rotation enabled without waiting on a spanning member
    (`SingleFolderWriterCanRotate`);
  - an honest current sealed keyring unlocks all prior epochs for any current
    reader, including a member who joined fresh at the current epoch
    (`HonestSnapshotComplete`);
  - historical wraps keep every covered epoch recoverable for retained members
    even after later poisoned bridges or keyrings
    (`WrapBackstopPreservesRetainedRecovery`).
  It explores 356,041 generated and 33,754 distinct states at depth 7.
- [`DocumentKeyringReachabilityStalePathGuard.cfg`](./DocumentKeyringReachabilityStalePathGuard.cfg)
  disables `CarryMultiLinkedFolders` while keeping `RequireFolderPathCurrent =
  TRUE`, checking in the bounded model that the path-currency guard alone
  enforces `NoRevokedLeak` even when a co-linked folder becomes stale. It
  explores 648,529 generated and 67,508 distinct states at depth 8.

## Negative controls

Five registered negative controls in
[`scripts/protocol/negative-controls/protocolDocumentKeyringNegativeControls.ts`](../../../scripts/protocol/negative-controls/protocolDocumentKeyringNegativeControls.ts)
each disable one single rule and require TLC to report the named violation:

- `document-keyring-unchecked-commitment` (`CheckCommitment = FALSE` on
  `DocumentKeyringReachability.cfg`): violates `NoBadKeyAccepted`.
- `document-keyring-wrap-stale-colinked-folder`
  (`RequireFolderPathCurrent = FALSE` on
  `DocumentKeyringReachabilityStalePathGuard.cfg`): violates `NoRevokedLeak`.
- `document-keyring-uncarried-colinked-folder`
  (`CarryMultiLinkedFolders = FALSE` on `DocumentKeyringReachability.cfg`):
  violates `MultiLinkedFoldersStayCurrent`.
- `document-keyring-no-wrap-backstop` (`UseWrapBackstop = FALSE` on
  `DocumentKeyringReachability.cfg`): violates
  `WrapBackstopPreservesRetainedRecovery`.
- `document-keyring-symmetric-wraps-block-cross-boundary`
  (`AllowPublicKeyCrossLinkWrap = FALSE` on `DocumentKeyringReachability.cfg`):
  violates `SingleFolderWriterCanRotate`.

## Boundary

Signatures, AES-GCM, HKDF, ML-KEM-1024, and container manifest path
verification are abstracted as booleans (`bridgeIntact`, `keyringHonest`,
`wrapOk`, `folderCurrent`). Choices with `honestBridge = FALSE`,
`honestKeyring = FALSE`, or `equivocateOther = TRUE` model a dishonest
authorized writer bypassing client sealing helpers to emit well-shaped,
wrong-key artifacts; honest clients always produce `honestBridge = TRUE`,
`honestKeyring = TRUE`, and `equivocateOther = FALSE`.

Residual availability boundary: if a dishonest writer poisons the keyring at
epoch `e` and a member joins fresh at `e` (or every retained member who held
historical wraps for epochs `< e` loses access), a fresh member lacks
`Recoverable(m) = FullHistory` and cannot decrypt those poisoned historical
epochs or seal a complete honest keyring until a retained member performs a
repairing honest rotation. `SingleFolderWriterCanRotate` therefore checks
structural enablement (`ENABLED CrossBoundaryRotate(m, TRUE, TRUE, FALSE)`) for
any single-folder writer that holds the current DEK and full history, matching
the authorized-writer availability boundary in
[`KeyringReachability`](../container-keying/KeyringReachability.md) and
[Availability Is Out Of Scope](../../../docs/security-guarantees/boundaries.md#availability-is-out-of-scope).
`MultiLinkedFoldersStayCurrent` and `SingleFolderWriterCanRotate` are
structural enablement invariants directly gated by `CarryMultiLinkedFolders`
and `AllowPublicKeyCrossLinkWrap`, rather than temporal liveness properties
under fairness.

Update-level void verdicts under committed keys are covered separately by
[`ContentKeyCommitment`](./ContentKeyCommitment.md), and carried ancestor
repair by
[`InaccessibleIntermediateRepair`](../container-keying/InaccessibleIntermediateRepair.md).
This is exhaustive bounded model checking, not an unbounded proof.
