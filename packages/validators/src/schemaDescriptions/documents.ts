import { describeSchema } from "../jsonSchemaAnnotations";
import {
  DocumentContentKeyBundleRequestSchema,
  DocumentContentKeyTargetEnvelopeSchema,
  DocumentCreateRequestSchema,
  DocumentCreateSeedRequestSchema,
  DocumentLinkSetMutationRequestSchema,
  DocumentPurgeRequestSchema,
  DocumentSyncOutgoingUpdateSchema,
  DocumentSyncRequestSchema,
} from "../request";
import {
  DocumentContentHeadResponseSchema,
  DocumentContentKeyBundleResponseSchema,
  DocumentContentKeyTargetEnvelopeResponseSchema,
  DocumentCreateResponseSchema,
  DocumentKekTargetsResponseSchema,
  DocumentLinkSetMutationResponseSchema,
  DocumentMutationErrorCodeSchema,
  DocumentMutationFailureResponseSchema,
  DocumentNotFoundErrorResponseSchema,
  DocumentPeerFrontierSchema,
  DocumentPurgeProofResponseSchema,
  DocumentPurgeResponseSchema,
  DocumentSyncBadRequestErrorResponseSchema,
  DocumentSyncErrorResponseSchema,
  DocumentSyncPullPageResponseSchema,
  DocumentSyncResponseSchema,
  DocumentSyncUpdateResponseSchema,
} from "../response";

describeSchema(
  DocumentContentKeyTargetEnvelopeSchema,
  "A document content key wrapped to one container KEK.",
  {
    containerKeyEpochId: "Id of the container KEK epoch that wraps the key.",
    containerManifestHash: "Container manifest head the wrap was made under.",
    wrappedKey: "The content key encrypted under the container KEK.",
    wrappingMetadata:
      "Wrapping suite and ML-KEM-1024 ciphertext needed to unwrap `wrappedKey`.",
  },
);

describeSchema(
  DocumentContentKeyTargetEnvelopeResponseSchema,
  "A stored wrap of a document content key to one container KEK.",
  {
    containerKeyEpochId: "Id of the container KEK epoch that wraps the key.",
    containerManifestHash: "Container manifest head the wrap was made under.",
    wrappedKey: "The content key encrypted under the container KEK.",
    wrappingMetadata:
      "Wrapping suite and ML-KEM-1024 ciphertext needed to unwrap `wrappedKey`.",
  },
);

describeSchema(
  DocumentContentKeyBundleRequestSchema,
  "A content-key bundle: one document content-key epoch wrapped to every linked container's KEK.",
  {
    contentKeyCommitment:
      "The epoch's content-key commitment: an HKDF output of the wrapped key. It opens an epoch and must repeat the stored one when a link adds targets.",
    linkSetManifestHash:
      "Document link-set manifest the targets were derived from.",
    predecessorBridge:
      "Required non-null when opening epoch >= 2; omitted or null at epoch 1 and on same-epoch additive links.",
    sealedKeyring:
      "Required non-null when opening epoch >= 2; omitted or null at epoch 1 and on same-epoch additive links.",
    signedBundle:
      "Writer-signed content-key bundle required when opening any new epoch; optional on same-epoch additive links.",
    targetHash:
      "Target hash the wraps must match; the API derives it from verified access state.",
  },
);

describeSchema(
  DocumentContentKeyBundleResponseSchema,
  "A stored content-key bundle for one document content-key epoch.",
  {
    contentKeyCommitment:
      "The epoch's content-key commitment; every update of the epoch carries it in its signed envelope.",
    linkSetManifestHash:
      "Document link-set manifest the targets were derived from.",
    predecessorBridge:
      "Write-once predecessor DEK bridge for epoch >= 2, or null at epoch 1.",
    previousBundleHash:
      "Optional 64-character lowercase hex bundleHash of contentKeyEpoch - 1 (or null at epoch 1) supplied when a batch exceeds the inline transparencyProof inclusion cap so clients can compute overflow DEK leaf hashes for /proofs/inclusion verification.",
    sealedKeyring:
      "Sealed predecessor DEK keyring for epoch >= 2 on writer projections, or null at epoch 1 and on historical sync-page bundles.",
    signedBundle:
      "Write-once ML-DSA-87 writer-signed commitment that opened this content-key epoch.",
    targetHash: "Hash of the key target set the wraps cover.",
  },
);

describeSchema(
  DocumentKekTargetsResponseSchema,
  "The key targets the API derived for a document from its link set: one per linked container KEK.",
  {
    documentKeyTargetHash:
      "Hash of the derived target set; write headers and bundles must match it.",
    linkedContainerKeyEpochIds: "Current KEK epochs of the linked containers.",
    linkedContainerManifestHashes:
      "Current manifest heads of the linked containers.",
  },
);

describeSchema(
  DocumentSyncOutgoingUpdateSchema,
  "One encrypted Loro update a client uploads, with its signed write header.",
  {
    dependencyVersionVector:
      "Version vector of the operations the update depends on outside itself: one past each peer's latest such operation, as Loro decodes the payload's start frontiers. Signed in the content-record metadata. The server refuses an update that depends on an operation it has not committed (`document_sync_dependency_uncommitted`), and a reader voids one whose payload depends on other operations.",
    encryptedData:
      "Base64 ciphertext of the update under the document content key.",
    id: "Client-chosen update id; a retry with the same id is accepted only if the ciphertext and header are identical.",
    partialEndVersionVector:
      "Version vector the update brings the document to. It must declare at least one operation past `partialStartVersionVector`.",
    partialStartVersionVector: "Version vector the update starts from.",
    plaintextHash:
      "Hash of the plaintext update, committed by the write header.",
    writeHeader:
      "Signed write header binding the ciphertext to the document, access manifest, content-key epoch, target hash, and writer.",
  },
);

describeSchema(
  DocumentSyncRequestSchema,
  "A document sync: uploads encrypted updates and asks for the ones the client is missing, one page at a time.",
  {
    authorizingContainerPathRefs:
      "Container paths that authorize a write; reads may omit them.",
    containerRekeys:
      "Container rekeys to commit first in the same transaction.",
    contentKeyBundle:
      "A new content-key bundle, when the write advances the content-key epoch.",
    contentKeyEpoch: "Content-key epoch the client is writing and reading at.",
    expectedLinkSetManifestHash:
      "The document link-set manifest head the client planned against; a different current head is refused as stale.",
    expectedTargetHash: "The key target hash the client planned against.",
    includeCommittedFrontier:
      "When true, asks the server to include `pullPage.committedVersionVector` (aggregated from committed update spans) so a writer reconciling restore-lost operations can compare its local frontier in one round trip.",
    inlineRekeyCommitId:
      "Marker that makes carried rekeys and the write replay-safe as one transaction; present exactly when `containerRekeys` is non-empty.",
    localVersionVector:
      "The client's current version vector; the response returns updates it does not cover.",
    maxPageUpdates:
      "The most updates this page may hold, below the server's own limit. A client sends 1 while it isolates the updates a process death left unattributed, so each is read alone and a death counts toward it; absent, the server's limit applies.",
    minLsn:
      "Commit LSN the server must have reached before answering, for read-after-write consistency.",
    outgoingUpdates: "Encrypted updates to upload.",
    processedThroughUpdateId:
      "The `throughUpdateId` of the client's last completed pull: it has imported or voided every update committed up to that one, so the response returns only later updates its version vector does not cover. Needs a non-null `localVersionVector`; an id outside this document is ignored.",
    pullCursor:
      "Continuation cursor from the previous page; a continuation is read-only.",
    recoveryRepublish:
      "When true on a billing-purge replacement personal organization owned by the caller, newly claimed unowned pre-purge peers are recorded as user-scoped recovery peers (`user-recovery`) so sibling devices can converge partially seen pre-purge history without duplicating operations; existing device-owned peers are never overridden.",
    supportsPullPagination: "Always true; every response is paged.",
  },
);

describeSchema(
  DocumentContentHeadResponseSchema,
  "Transparency log `document_content_head` coordinates committed for a document update.",
  {
    committedVersionVectorHash:
      "Domain-separated SHA-256 hex digest of the document's cumulative committed version vector through `sequence`.",
    prevHash:
      "Prior logged `document_content_head` write-header hash for this document, or null on the first logged content head.",
    sequence: "Positive server commit sequence for the update.",
  },
);

describeSchema(
  DocumentSyncUpdateResponseSchema,
  "One stored encrypted update returned by a sync.",
  {
    accessEpoch: "Content-key epoch the update was written at.",
    authorizationTargets:
      "Container KEK targets the write was authorized against. Omitted when the write header's `targetHash` equals the request's `expectedTargetHash`; the client refills them from the content-key bundle it holds and re-hashes them against the signed hash.",
    authorFingerprint: "Signing key fingerprint of the writer.",
    contentHead:
      "Optional `document_content_head` transparency leaf coordinates committed for this update when an active transparency log is configured.",
    dependencyVersionVector:
      "Version vector of the operations the update depends on outside itself, as its writer signed it; every one was committed when the update was accepted.",
    encryptedData: "Base64 ciphertext of the update.",
    partialEndVersionVector:
      "Version vector the update brings the document to.",
    partialStartVersionVector: "Version vector the update starts from.",
    plaintextHash:
      "Hash of the plaintext update, committed by the write header.",
    writeHeader: "The update's signed write header.",
  },
);

describeSchema(
  DocumentSyncPullPageResponseSchema,
  "Whether more updates remain in this pull.",
  {
    committedVersionVector:
      "Encoded Loro version vector aggregated from the document's committed update spans on the server; present when requested via `includeCommittedFrontier` or when `processedCursorMissing` is true, omitted otherwise.",
    hasMore: "True exactly when `nextCursor` is set.",
    nextCursor:
      "Opaque cursor for the next page, or null on the last page; it grants nothing, and each page is reauthorized.",
    processedCursorMissing:
      "True on the first page when the request named `processedThroughUpdateId` but the server does not hold that update (for example after a point-in-time database restore); omitted otherwise.",
    throughUpdateCount:
      "How many updates the document held through `throughUpdateId`, counting it, the same on every page: 0 exactly when `throughUpdateId` is null. Updates are deleted only with their document, so in normal operation a later pull never counts fewer (a decrease indicates a point-in-time database restore); a container listing's `metadataUpdateCount` at or below it was read no later than this pull's bound.",
    throughUpdateId:
      "The last update committed when the pull began, the same on every page, or null when the document had none. Once the last page is processed, the client sends it back as `processedThroughUpdateId`.",
  },
);

describeSchema(
  DocumentSyncResponseSchema,
  "The result of a sync: which uploads were accepted, one page of missing updates, and the older-epoch key material to decrypt them. The current epoch's bundle and the key targets are the ones the request named, so they are not echoed.",
  {
    acceptedOutgoingContentHeads:
      "Optional `document_content_head` transparency leaf coordinates keyed by accepted outgoing update id when an active transparency log is configured.",
    acceptedOutgoingUpdateCreatedAt:
      "Server-recorded ISO-8601 creation timestamps keyed by accepted outgoing update id.",
    acceptedOutgoingUpdateIds:
      "Ids of uploaded updates that are now committed.",
    commitLsn:
      "Commit LSN after the request; pass it as `minLsn` to read your own writes from a replica.",
    commitLsnMode:
      "`tracked` for a durable backend position; `untracked` with the `0/0` sentinel when the backend cannot report one.",
    contentKeyBundles:
      "Bundles of older epochs that this page's updates were written at; never the epoch the request synced against.",
    transparencyProof:
      "Optional Gate 3 transparency proof envelope covering any inline container rekey manifests, newly opened content-key bundle epoch, and historical content-key bundles served in this response when an active transparency log is configured.",
    updates: "Encrypted updates the client's version vector does not cover.",
  },
);

describeSchema(
  DocumentSyncErrorResponseSchema,
  "A refused sync. The code tells the client what to do: commit rekeys first, replan, recover update ids, move ops off another device's peer or off uncommitted dependencies, or stop.",
  {
    peerFrontiers:
      "With `document_sync_peer_owned`, up to 64 peers another device owns that the request extends; with `document_sync_dependency_uncommitted`, up to 64 peers the request depends on past their committed frontier. Each carries the frontier committed before the request.",
    principalHeads:
      "With `document_sync_state_stale` from a carried rekey, up to 16 current principal heads to recover before replanning; advisory only.",
  },
);

describeSchema(
  DocumentPeerFrontierSchema,
  "A Loro peer the request extended that another device owns, or depends on past its committed frontier.",
  {
    committedEndCounter:
      "End (exclusive) of the peer's committed operations; the request may re-assert counters below it.",
    peerId: "Loro peer id, in decimal.",
  },
);

describeSchema(
  DocumentNotFoundErrorResponseSchema,
  "The document does not exist; clients treat only this coded 404 as deletion.",
);

describeSchema(
  DocumentSyncBadRequestErrorResponseSchema,
  "A malformed sync request, or a carried/opening content-key bundle whose epoch is ahead of the server's latest stored epoch (`document_sync_content_key_epoch_ahead`).",
);

describeSchema(
  DocumentCreateRequestSchema,
  "A signed document create: the hash of the document's first link-set manifest (the API derives the manifest), its content-key bundle, and optionally its first encrypted update.",
  {
    initialSync:
      "The document's first queued update, committed in the create transaction under every check a sync makes.",
  },
);

describeSchema(
  DocumentCreateSeedRequestSchema,
  "A create's seed: the one encrypted update a document is born with. The API checks and commits it as the document sync it stands for, made from the create's content-key bundle, expected hashes and target path.",
  {
    recoveryRepublish:
      "When true on a billing-purge replacement personal organization owned by the caller, marks the initial seed's unowned peers as user-scoped recovery peers (`user-recovery`).",
  },
);

describeSchema(
  DocumentCreateResponseSchema,
  "Acknowledges a document create by hash.",
  {
    bundleDigest:
      "Citation digest of the bundle a writer projection serves for the new link-set manifest; the author caches its own bundle for citation only when it matches.",
    contentKeyEpoch: "Content-key epoch the API stored.",
    eventHash: "Hash of the signed event.",
    manifestHash: "Hash of the committed document link-set manifest.",
    targetHash: "Key target hash the API derived.",
    initialSync:
      "Present exactly when the request carried a seed; names the accepted update and its commit position.",
    transparencyProof:
      "Optional Gate 3 transparency proof envelope covering the created document manifest, content-key bundle, and any inline container rekeys when an active transparency log is configured.",
  },
);

describeSchema(
  DocumentLinkSetMutationRequestSchema,
  "A signed `document.link` or `document.unlink` that changes the containers a document is linked into.",
  {
    authorizingContainerPathRefs:
      "Paths through which the caller may write the document now.",
    containerRekeys:
      "Container rekeys to commit first in the same transaction.",
    contentKeyBundle: "Content-key bundle for the new link set's targets.",
    expectedManifestHash:
      "Hash of the link-set manifest this mutation derives.",
    targetContainerPathRefs: "Path to the container being linked or unlinked.",
  },
);

describeSchema(
  DocumentLinkSetMutationResponseSchema,
  "Acknowledges a link or unlink by hash.",
  {
    bundleDigest:
      "Citation digest of the bundle a writer projection serves for the new link-set manifest; the author caches its own bundle for citation only when it matches.",
    manifestHash: "Hash of the new document link-set manifest head.",
    targetHash: "Key target hash the API derived for the new link set.",
    transparencyProof:
      "Optional Gate 3 transparency proof envelope covering the updated document manifest, content-key bundle, and any inline container rekeys when an active transparency log is configured.",
  },
);

describeSchema(
  DocumentMutationErrorCodeSchema,
  "A machine-readable reason a document mutation was refused.",
);

describeSchema(
  DocumentMutationFailureResponseSchema,
  "A refused document create, link, unlink, or purge.",
);

describeSchema(
  DocumentPurgeRequestSchema,
  "A signed `document.purge` citing the exact current path that authorizes it.",
  {
    authorizingContainerPathRefs:
      "Root-to-container path of the document's only linked container.",
  },
);

describeSchema(
  DocumentPurgeProofResponseSchema,
  "The signed proof that a document was purged, with the manifests and policy history a client needs to verify it.",
  {
    authorizingContainerPath: "Container path that authorized the purge.",
    documentManifest: "The document's last link-set manifest.",
    documentManifestPredecessors: "Earlier link-set manifests of the document.",
    purgeEvent: "The signed `document.purge` event.",
    transparencyProof:
      "Optional Gate 3 transparency proof envelope covering the prioritized `purge_proof`, terminal document manifest, authorizing container path, policy evidence, and manifest history when an active transparency log is configured.",
  },
);

describeSchema(
  DocumentPurgeResponseSchema,
  "The purge proof. Blobs only this document referenced are soft-deleted and reclaimed later by garbage collection.",
  {
    reclaimedBlobStorageKeys:
      "Object-store keys reclaimed during the request; currently always empty, because reclamation is deferred.",
    transparencyProof:
      "Optional Gate 3 transparency proof envelope covering the prioritized `purge_proof`, terminal document manifest, authorizing container path, policy evidence, and manifest history when an active transparency log is configured.",
  },
);
