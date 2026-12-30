import { describeSchema } from "../jsonSchemaAnnotations";
import {
  BlobAttachmentBindRequestSchema,
  BlobAttachmentDetachRequestSchema,
  BlobContentKeyBundleRequestSchema,
  BlobContentKeyTargetEnvelopeRequestSchema,
  BlobStagedBlobRequestSchema,
  ContainerManifestRefArrayArraySchema,
  ContainerManifestRefSchema,
  InitiateMultipartBlobStageRequestSchema,
  PrincipalPolicyRefListSchema,
  PrincipalPolicyRefSchema,
} from "../request";
import {
  BlobAttachmentBindResponseSchema,
  BlobAttachmentDetachResponseSchema,
  BlobAttachmentSummarySchema,
  BlobBytesConflictErrorResponseSchema,
  BlobContentKeyBundleResponseSchema,
  BlobContentKeyTargetEnvelopeResponseSchema,
  BlobKekTargetsResponseSchema,
  BlobMutationFailureResponseSchema,
  InitiateMultipartBlobStageResponseSchema,
  ListDocumentAttachmentsResponseSchema,
  ListRecoverableDocumentAttachmentsResponseSchema,
  MultipartBlobStageConflictErrorResponseSchema,
  MultipartBlobStageNotFoundErrorResponseSchema,
  MultipartBlobStagePartSchema,
  MultipartBlobStageStatusResponseSchema,
  RecoverableBlobAttachmentSummarySchema,
  ReportMissingBlobBytesResponseSchema,
  SyncWatermarkSchema,
} from "../response";
import {
  AccessEventBundleWireResponseSchema,
  AccessManifestBundleWireResponseSchema,
  MultipartBlobPartDescriptorSchema,
  MultipartBlobPartUploadSchema,
  MultipartBlobPartUploadSourceSchema,
  ServedAccessManifestBundleWireResponseSchema,
} from "../util";

describeSchema(
  AccessEventBundleWireResponseSchema,
  "A signed access event as stored: the event, its typed body, and its hash, which clients verify before trusting.",
  {
    body: "Event-type-specific body the signature commits to.",
    eventHash: "Hash of the canonical signed event.",
  },
);

describeSchema(
  AccessManifestBundleWireResponseSchema,
  "A signed access manifest with the event that produced it, exactly as the API stores it.",
  {
    manifestHash:
      "Hash of the canonical manifest; other responses cite the manifest by this value.",
    state: "Derived structural state the manifest commits to.",
  },
);

describeSchema(
  ServedAccessManifestBundleWireResponseSchema,
  "A signed access manifest with the event that produced it, as a writer projection serves it: the state omits what the bundle's own signed bytes name, which clients fill back from those bytes.",
  {
    manifestHash:
      "Hash of the canonical manifest; other responses cite the manifest by this value.",
    state:
      "The derived state without the fields the hash-committed manifest and, for a container, the signed body name in full (version, object id, organization, epoch, predecessor, event hash, key epoch and public key). It keeps a container's parent pin, metadata document, system slot, direct grants and referenced principal heads, and a document's linked containers.",
  },
);

describeSchema(
  ContainerManifestRefSchema,
  "Cites a container access manifest the API already stores, instead of resending the signed bundle.",
  {
    containerId:
      "Advisory; the API keys the lookup off the stored bundle's own container and rejects a mismatch.",
    manifestHash:
      "Hash of the cited manifest. Path and previous-manifest citations must name current heads; history citations name earlier manifests.",
  },
);

describeSchema(
  ContainerManifestRefArrayArraySchema,
  "A list of authorizing container paths, each a root-to-leaf chain of container manifest citations.",
);

describeSchema(
  SyncWatermarkSchema,
  "The last row a listing page returned, by update time and id; the next page starts after it.",
);

describeSchema(
  PrincipalPolicyRefSchema,
  "Cites the principal policy head a mutation was planned against, instead of resending the signed policy; the API refuses it as stale unless it is the current head.",
  {
    stateHash:
      "Hash of the signed state, which commits to its membership projection and grants.",
  },
);

describeSchema(
  PrincipalPolicyRefListSchema,
  "The principal policy heads a container mutation was planned against.",
);

describeSchema(
  InitiateMultipartBlobStageRequestSchema,
  "Opens a blob stage for one encrypted object.",
  {
    organizationId:
      "Organization the blob will belong to; it must match the destination document's organization at bind time.",
    byteLength: "Exact size of the complete encrypted object.",
    sha256:
      "SHA-256 of the complete encrypted object, checked when the bind assembles it.",
    firstParts:
      "The one to four parts the client sends first, so the response can carry their upload sources.",
  },
);

describeSchema(
  InitiateMultipartBlobStageResponseSchema,
  "A new blob stage and the upload sources for its first parts.",
  {
    expiresAt:
      "When the stage expires; an attachment bind must complete it before then.",
    partUploads:
      "One upload source per requested first part, in request order.",
    uploadId:
      "Object-store multipart upload id; later part authorizations name it.",
    uploadedParts: "Parts already uploaded.",
  },
);

describeSchema(
  MultipartBlobStageStatusResponseSchema,
  "A blob stage's progress, used to resume an interrupted upload.",
  {
    completed:
      "True once an attachment bind assembled and verified the object.",
    uploadedParts: "Parts uploaded so far, with their ETags.",
  },
);

describeSchema(
  MultipartBlobStagePartSchema,
  "One uploaded part of a blob stage.",
  { etag: "Object-store ETag confirming the part's bytes." },
);

describeSchema(
  MultipartBlobPartDescriptorSchema,
  "One encrypted part as the client will send it.",
  {
    contentMd5:
      "Base64 MD5 of the part's bytes; a signed upload URL is bound to it.",
  },
);

describeSchema(
  MultipartBlobPartUploadSchema,
  "One part's descriptor and where to send its bytes.",
);

describeSchema(
  MultipartBlobPartUploadSourceSchema,
  "Short-lived signed upload URL that accepts exactly this part directly in object storage.",
);

describeSchema(
  BlobStagedBlobRequestSchema,
  "Names the blob stage an attachment bind completes, with the blob's signed write header.",
  {
    writeHeader:
      "Signed write header committing to the blob id, access manifest, content-key epoch, target hash, and ciphertext hash.",
  },
);

describeSchema(
  BlobContentKeyTargetEnvelopeRequestSchema,
  "The blob content key wrapped to one container KEK for one attachment binding.",
  {
    containerKeyEpoch: "Epoch of the container KEK that wraps the key.",
    containerKeyEpochId: "Id of that container KEK epoch.",
    containerManifestHash: "Container manifest head the wrap was made under.",
    wrappedKey: "The content key encrypted under the container KEK.",
    wrappingMetadata:
      "Wrapping suite and ML-KEM-1024 ciphertext needed to unwrap `wrappedKey`.",
  },
);

describeSchema(
  BlobContentKeyTargetEnvelopeResponseSchema,
  "A stored wrap of a blob content key to one container KEK for one attachment binding.",
  {
    containerKeyEpochId: "Id of the container KEK epoch that wraps the key.",
    containerManifestHash: "Container manifest head the wrap was made under.",
    wrappedKey: "The content key encrypted under the container KEK.",
    wrappingMetadata:
      "Wrapping suite and ML-KEM-1024 ciphertext needed to unwrap `wrappedKey`.",
  },
);

describeSchema(
  BlobContentKeyBundleRequestSchema,
  "A blob content-key bundle: the blob content key wrapped to every container KEK target of the new binding.",
  {
    targetHash:
      "Target hash the wraps must match; the API derives it from verified access state.",
  },
);

describeSchema(
  BlobContentKeyBundleResponseSchema,
  "A blob content-key bundle: the blob content key wrapped to the container KEKs of its active attachment bindings.",
  { targetHash: "Hash of the key target set the wraps cover." },
);

describeSchema(
  BlobKekTargetsResponseSchema,
  "The key targets the API derived for a blob from its active attachment bindings and their documents' linked containers.",
  {
    activeBindingIds: "Attachment bindings currently referencing the blob.",
    blobAccessManifestHash:
      "Access manifest hash the blob's writes are bound to.",
    blobKeyTargetHash: "Hash of the derived target set.",
    linkedContainerKeyEpochIds:
      "Current container KEK epochs of the linked containers.",
  },
);

describeSchema(
  BlobAttachmentBindRequestSchema,
  "A signed `attachment.bind`: puts a blob in a document slot, optionally completing a blob stage and committing the document's first update.",
  {
    authorizingContainerPathRefs:
      "Container paths that authorize the write; the API resolves the document link-set manifest itself.",
    body: "Signed bind body naming the binding, blob, document, slot, replaced binding, and document manifest hash.",
    containerRekeys:
      "Container rekeys to commit first in the same transaction.",
    documentSync:
      "The document's first queued update, committed with the bind under every check a standalone sync makes.",
    documentVersionVector:
      "Encoded Loro version vector of the document the uploader checked the slot against. The API refuses the bind with `409 attachment_document_changed` while the document has a committed update, after `processedThroughUpdateId` when one is sent, that this version lacks; the uploader pulls, checks the slot still asks for these bytes, and retries with the newer version.",
    processedThroughUpdateId:
      "The uploader's processed cursor, sent only with a version that covers the frontier recorded with it. The API weighs only the updates committed after it, so an update the uploader voided does not refuse the bind; an id this document does not hold weighs every update.",
    stagedBlob:
      "The blob stage to promote; absent when binding a blob that is already committed.",
  },
);

describeSchema(
  BlobAttachmentBindResponseSchema,
  "Acknowledges a bind by hash, so the client can compare it with what it signed.",
  {
    blobAccessManifestHash:
      "Access manifest hash of the blob after the bind, from the targets the API resolved.",
    blobKeyTargetHash:
      "Hash of the KEK target set the API resolved for the blob after the bind.",
    contentKeyEpoch: "Content-key epoch the API stored for the blob.",
    documentManifestHash:
      "Document link-set manifest head the bind was checked against.",
    eventHash: "Hash of the signed bind event.",
    previousBindingId: "Binding this one replaced in the slot, or null.",
    writeHeaderHash: "Hash of the stored blob write header.",
    documentSync:
      "Present exactly when the request carried `documentSync`; names the accepted update.",
    transparencyProof:
      "Optional Gate 3 transparency proof envelope covering the committed `attachment.bind` leaf, any inline container rekey manifests, and any newly opened carried document content-key bundle epoch when an active transparency log is configured.",
  },
);

describeSchema(
  BlobAttachmentDetachRequestSchema,
  "A signed `attachment.detach` that removes an active binding from its slot.",
  {
    authorizingContainerPathRefs: "Container paths that authorize the write.",
    containerRekeys:
      "Container rekeys to commit first in the same transaction.",
    documentVersionVector:
      "Encoded Loro version vector of the document the client read when it found the slot removed, with none of its own ops unsent. The API refuses the detach with `409 attachment_document_changed` while the document has a committed update, after `processedThroughUpdateId` when one is sent, that this version lacks, or while the binding's bind version holds an op no committed update declares, such as a restore whose content update is still on its way.",
    processedThroughUpdateId:
      "The client's processed cursor, sent as on a bind: the API weighs only the updates committed after it; an id this document does not hold weighs every update.",
  },
);

describeSchema(
  BlobAttachmentDetachResponseSchema,
  "Confirms which binding was detached.",
  {
    transparencyProof:
      "Optional Gate 3 transparency proof envelope covering the committed `attachment.detach` leaf and any inline container rekey manifests when an active transparency log is configured.",
  },
);

const sharedAttachmentBindingDescriptions = {
  bindingEvent: "The signed `attachment.bind` event.",
  documentManifestHash:
    "Document link-set manifest head the binding was made under.",
  previousBindingId: "Binding this one replaced, or null.",
  previousEventHash:
    "Predecessor slot event hash committed as `prevHash` on the binding's transparency leaf (null on initial bind), attached on >1,024-leaf overflow items so clients can verify inclusion via `/proofs/inclusion`.",
  writeAuthorization:
    "Key targets the blob's write was authorized against. Its `targets` are omitted when its `blobKeyTargetHash` equals `blobKekTargets.blobKeyTargetHash`; the reader refills them from `blobKekTargets.targets` and re-hashes them.",
  writeHeader: "The blob's signed write header.",
} as const;

describeSchema(
  BlobAttachmentSummarySchema,
  "One active attachment binding with everything a reader needs to verify and decrypt its blob.",
  {
    ...sharedAttachmentBindingDescriptions,
    bytesMissing:
      "Present and true when the API has verified this bound blob's object-store bytes are missing and needs an authorized holder to upload and bind a replacement.",
  },
);

describeSchema(
  ListDocumentAttachmentsResponseSchema,
  "A document's active attachment bindings and optional transparency proof envelope.",
  {
    attachments: "Active attachment bindings for the document.",
    transparencyProof:
      "Optional Gate 3 transparency proof envelope covering up to 1,024 prioritized `attachment.bind` leaves and their document manifest heads when an active transparency log is configured.",
  },
);

describeSchema(
  ReportMissingBlobBytesResponseSchema,
  "Confirms whether the server verified the blob's object-store bytes as missing.",
  {
    blobId: "Committed blob id that was checked.",
    bytesMissing:
      "True when the object bytes are confirmed absent from object storage; false when they are present.",
  },
);

describeSchema(
  RecoverableBlobAttachmentSummarySchema,
  "One detached attachment binding whose encrypted blob remains within the retention grace period, with everything a writer needs to verify and decrypt it.",
  {
    ...sharedAttachmentBindingDescriptions,
    detachedAt: "ISO-8601 timestamp when the attachment binding was detached.",
  },
);

describeSchema(
  ListRecoverableDocumentAttachmentsResponseSchema,
  "A document's detached attachment bindings whose encrypted blobs remain recoverable within the retention grace period, newest detachment first, with an optional transparency proof envelope.",
  {
    attachments:
      "Recoverable detached attachment bindings ordered newest detachment first.",
    transparencyProof:
      "Optional Gate 3 transparency proof envelope covering up to 1,024 prioritized `attachment.bind` leaves and their document manifest heads when an active transparency log is configured.",
  },
);

function describeCodedError(
  schema: Parameters<typeof describeSchema>[0],
  summary: string,
  code: string,
): void {
  describeSchema(schema, summary, { code });
}

describeCodedError(
  BlobBytesConflictErrorResponseSchema,
  "A 409 conflict reading committed blob bytes.",
  "`blob_bytes_missing` when the blob row exists in Postgres but its encrypted bytes are absent from object storage.",
);

describeCodedError(
  BlobMutationFailureResponseSchema,
  "A refused attachment bind or detach.",
  "`container_unavailable` when a container the write depends on no longer exists; `attachment_access_state_stale` when a container manifest head, document link-set manifest head, or blob KEK target set advanced after the client fetched its writer projection (the client refreshes the projection, re-wraps and re-signs while reusing any completed stage, and retries); `attachment_document_changed` when the document has a committed update the request's `documentVersionVector` lacks, or, for a detach, when the binding was bound at a version holding an op no committed update declares. The client pulls, checks the slot again, and retries.",
);

describeSchema(
  MultipartBlobStageNotFoundErrorResponseSchema,
  "The blob stage, its upload, or its staged object no longer exists; only this coded 404 permits starting a fresh stage.",
);

describeCodedError(
  MultipartBlobStageConflictErrorResponseSchema,
  "A 409 for a blob stage.",
  "`multipart_blob_stage_expired` when the stage expired, which permits starting a fresh one; uncoded conflicts are terminal.",
);
