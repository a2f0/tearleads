# Covering-Baseline Unlinks and Empty-Frontier Link Advances

[`EmptyFrontierUnlink.tla`](./EmptyFrontierUnlink.tla) models the acceptance
gates that still enforce frontier checks during document link-set mutations:
a covering-[rotation baseline](../../docs/glossary/keys.md#rotation-baseline)
unlink, and a link that advances the
[content-key](../../docs/glossary/keys.md#content-key) epoch. Baseline-free
unlinks carry writer-signed DEK bridge and keyring artifacts and are modeled
separately in
[`DocumentKeyringReachability`](./DocumentKeyringReachability.md).

An honest document link wraps the current content key to the newly linked
container via ML-KEM-1024 without advancing the epoch; a link that attempts to
advance the epoch carries no rotation baseline, so the server permits it only
after proving the committed frontier is empty under the document manifest-head
write lock that sync writers also take exclusively. A baseline-carrying unlink
commits its segments whole in the unlink's transaction and covers the committed
frontier under the same lock.

The abstraction maps to production at these seams:

| Model action or predicate | Production implementation |
| --- | --- |
| `CheckCoveringUnlink` / `RejectCoveringUnlink` / `CommitCoveringUnlink` | [`assertAtomicRotationBaselineCoversCommittedFrontier`](../../packages/api/src/workflows/documents/mutations/atomicRotationBaseline.ts) + [`appendAtomicRotationBaseline`](../../packages/api/src/workflows/documents/mutations/atomicRotationBaseline.ts), which refuses a group it did not insert whole. A baseline whose earlier segments were staged goes through the same two: the first locks and checks the stage ([`lockStagedBaselineForCommit`](../../packages/api/src/workflows/documents/mutations/stagedBaselineCommit.ts)), the second commits it ahead of the final segment ([`promoteStagedBaselineSegments`](../../packages/api/src/workflows/documents/mutations/stagedBaselinePromotion.ts)) |
| `BaselineAccepted` | the frontier comparison in `assertAtomicRotationBaselineCoversCommittedFrontier`, against the coverage [`requireOutgoingBaselineGroup`](../../packages/api/src/workflows/documents/mutations/outgoingBaselineGroup.ts) reads from the segments' spans, or [`assertStagedBaselineCoversCommittedFrontier`](../../packages/api/src/workflows/documents/mutations/stagedBaselineCommit.ts) reads from a stage's |
| `BeginLinkAdvance` / `LinkAdvancesEpoch` / `RejectLinkAdvance` | [`assertLinkKeepsCommittedContentKeyEpoch`](../../packages/api/src/workflows/documents/mutations/linkContentKeyEpoch.ts) inside [`advanceDocumentLinkSet`](../../packages/api/src/workflows/documents/mutations/mutateDocumentLinkSet.ts) |
| `FrontierEmpty` | [`hasCommittedDocumentUpdate`](../../packages/api/src/workflows/documents/mutations/committedDocumentUpdates.ts), the emptiness proof |
| `WriterMayCommit` | the exclusive manifest-head locks in [`lockDocumentLinkSetMutationFrontier`](../../packages/api/src/workflows/documents/mutations/mutateDocumentLinkSet.ts) and [`lockSyncDocumentWriteFrontier`](../../packages/api/src/workflows/documents/mutations/syncWriteFrontier.ts) |
| the client sending an empty baseline only with a processed cursor (boundary assumption) | [`buildDocumentRotationBaseline`](../../packages/client-sdk/src/workflows/documents/rotationBaseline.ts) returning null for a history with no operations and no cursor; the server refuses an empty one without a cursor in [`judgeDocumentBaselineGroup`](../../packages/api/src/documents/documentBaselineGroup.ts), and an empty segment anywhere else in [`assertOutgoingSpanOrEmptyBaseline`](../../packages/api/src/workflows/documents/mutations/outgoingUpdateShape.ts) |

The checked configuration sets `LockedUnlink = TRUE`, matching production, and
the invariants require that no modeled rotation ever orphans a committed update
and that the frontier observation stays true through the commit window. Setting
`LockedUnlink = FALSE` makes TLC report the `NoDataLoss` violation immediately.
The negative control `empty-frontier-unlink-unlocked` verifies that.
`RequireEmptyFrontierOnLinkAdvance = FALSE` lets a link advance the epoch over
committed updates (`empty-frontier-link-advances-epoch`, `#2365` finding 28).
`FrontierCheck = "uncovered"` checks only the uncovered frontier, letting a
link advance strand an earlier rotation baseline
(`empty-frontier-check-ignores-baselines`).

A client's baseline covers the frontier it held, which may fall short of the
committed one. `CheckBaselineCoversFrontier = FALSE` accepts a short baseline
(`empty-frontier-short-baseline`). `BaselineFrontier = "uncovered"` compares
only with the frontier since the latest baseline, stranding an earlier baseline
across two consecutive rotations
(`empty-frontier-baseline-skips-earlier-baseline`). `CommitWholeBaseline = FALSE`
allows partial segment commit (`empty-frontier-partial-baseline-commit`).

The committed frontier a covering baseline must cover is the one after its
signed processed cursor ([BaselineCursorCoverage](./BaselineCursorCoverage.md));
here `total` counts the updates after it. Bounds stay small (`MaxUpdates = 3`).
