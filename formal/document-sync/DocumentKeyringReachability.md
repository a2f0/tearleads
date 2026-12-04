# Document Keyring Reachability And Cross-Boundary Wrapping

[`DocumentKeyringReachability.tla`](./DocumentKeyringReachability.tla) models
document content-key rotation without mandatory rotation baselines
([#3588](https://github.com/a2f0/tearleads/issues/3588), decisions C1 and 2B):
each new content-key epoch seals its predecessor DEK in an immutable bridge and
all prior DEKs in a fixed-width sealed DEK keyring, wraps the new DEK to every
linked container's verified `containerKeyPublicKey` via ML-KEM-1024, and signs
the bundle with the rotating device's ML-DSA-87 key.

Two folders (`A` and `B`) share one linked document. Alice has access only to
folder `A` and Bob only to folder `B`: no member spans both folders. An honest
rotator holding only one folder's KEK still rotates the document independently
by wrapping the new DEK to both folders' verified `containerKeyPublicKey`s,
provided ancestor revocations keep multi-linked folders current. Readers verify
every unwrapped DEK against its epoch's stored `contentKeyCommitment`, fall back
to historical folder wraps (`UseWrapBackstop`) if a dishonest rotator poisoned a
bridge or keyring, and repair poisoned keyrings on their next honest rotation.

## Production Mapping

| Model action or predicate | Production seam |
| --- | --- |
| `CrossBoundaryRotate` / `CanWrapTarget` | [`wrapContentKeyToContainerPublicKey`](../../packages/crypto/src/envelopes/mlKemContentKeyEnvelope.ts), [`signDocumentContentKeyBundle`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyBundle.ts), and [`verifyDocumentContentKeyBundle`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyBundle.ts) |
| `bridgeIntact` | [`createDocumentContentKeyPredecessorBridge`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyPredecessor.ts) and [`unwrapDocumentContentKeyPredecessorBridge`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyPredecessor.ts) |
| `keyringHonest` | [`sealDocumentContentKeyKeyring`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyKeyring.ts), [`openDocumentContentKeyKeyring`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyKeyring.ts), and [`assertSealedDocumentContentKeyKeyringLength`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyKeyring.ts) |
| `CheckCommitment` / `ReaderOpen` | [`deriveDocumentContentKeyCommitment`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyCommitment.ts), [`assertDocumentContentKeyMatchesCommitment`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyCommitment.ts), and [`verifyDocumentContentKeyKeyringEntry`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyKeyring.ts) |
| `HeldFromWraps` / `Recoverable` | [`unwrapContentKeyFromContainerKek`](../../packages/crypto/src/envelopes/mlKemContentKeyEnvelope.ts) and [`openDocumentContentKeyKeyring`](../../packages/crypto/src/keying/documentContentKey/documentContentKeyKeyring.ts) |

## Registered configuration

[`DocumentKeyringReachability.cfg`](./DocumentKeyringReachability.cfg) checks
four epochs, two isolated folders (`A` and `B`), and two single-folder members
(`alice` and `bob`) with all production rules enabled. It checks that:

- no rotation wraps a fresh DEK to a stale co-linked folder (`NoRevokedLeak`);
- no reader accepts key material that fails its epoch commitment
  (`NoBadKeyAccepted`);
- ancestor revocations keep multi-linked folders current
  (`MultiLinkedFoldersStayCurrent`);
- a single-folder writer rotates independently without waiting on a spanning
  member (`SingleFolderWriterCanRotate`);
- an honest current sealed keyring unlocks all prior epochs for any current
  reader, including a member who joined fresh at the current epoch
  (`HonestSnapshotComplete`);
- historical wraps keep every covered epoch recoverable for retained members
  even after later poisoned bridges or keyrings
  (`WrapBackstopPreservesRetainedRecovery`).

The run explores 356,041 generated and 33,754 distinct states at depth 8.

## Negative controls

Five registered negative controls in
[`scripts/protocol/protocolDocumentKeyringNegativeControls.ts`](../../scripts/protocol/protocolDocumentKeyringNegativeControls.ts)
each disable one rule and require TLC to report the named violation:

- `document-keyring-unchecked-commitment` (`CheckCommitment = FALSE`): violates
  `NoBadKeyAccepted`.
- `document-keyring-wrap-stale-colinked-folder`
  (`CarryMultiLinkedFolders = FALSE`, `RequireFolderPathCurrent = FALSE`):
  violates `NoRevokedLeak`.
- `document-keyring-uncarried-colinked-folder`
  (`CarryMultiLinkedFolders = FALSE`): violates `MultiLinkedFoldersStayCurrent`.
- `document-keyring-no-wrap-backstop` (`UseWrapBackstop = FALSE`): violates
  `WrapBackstopPreservesRetainedRecovery`.
- `document-keyring-symmetric-wraps-block-cross-boundary`
  (`AllowPublicKeyCrossLinkWrap = FALSE`): violates
  `SingleFolderWriterCanRotate`.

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
repairing honest rotation. `SingleFolderWriterCanRotate` therefore asserts
`ENABLED CrossBoundaryRotate(m, TRUE, TRUE, FALSE)` for any single-folder
writer that holds the current DEK and full history, matching the authorized-
writer availability boundary in
[`KeyringReachability`](../container-keying/KeyringReachability.md) and
[Availability Is Out Of Scope](../../docs/security-guarantees/boundaries.md#availability-is-out-of-scope).

Update-level void verdicts under committed keys are covered separately by
[`ContentKeyCommitment`](./ContentKeyCommitment.md), and carried ancestor
repair by
[`InaccessibleIntermediateRepair`](../container-keying/InaccessibleIntermediateRepair.md).
This is exhaustive bounded model checking, not an unbounded proof.
