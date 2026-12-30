import type { BlobEnvelopeHeaderRecord } from "@tearleads/crypto";
import type {
  BlobAttachmentBindRequest,
  BlobAttachmentDetachRequest,
} from "@tearleads/validators/request";
import type {
  BlobAttachmentBindResponse,
  BlobAttachmentDetachResponse,
  BlobMutationErrorCode,
} from "@tearleads/validators/response";
import type { AppliedContainerRekey } from "../../containers/mutations";
import type { CanonicalTransparencyLeaf } from "../../transparency/leafTypes";

type BlobMutationStatus = 400 | 403 | 404 | 409 | 503;

export class BlobMutationError extends Error {
  constructor(
    message: string,
    readonly status: BlobMutationStatus,
    /**
     * Behavior-bearing code rendered into the response body: the shared
     * `container_unavailable` proof, a bind's or detach's retryable
     * `attachment_access_state_stale` or `attachment_document_changed`. Every
     * other blob failure is an uncoded diagnostic (see
     * BlobMutationFailureResponseSchema).
     */
    readonly code?: BlobMutationErrorCode | undefined,
  ) {
    super(message);
    this.name = "BlobMutationError";
  }
}

export interface BindBlobAttachmentInput {
  readonly blobId: string;
  readonly fingerprint: string;
  readonly request: BlobAttachmentBindRequest;
  /**
   * The authoring session, used only to tag the emitted bind event with an
   * `origin` so the ws router skips echoing the bind back over this session's
   * own socket. Not used by the persistence workflow itself.
   */
  readonly sessionId: string;
  readonly userId: string;
}

export interface PrevalidatedMultipartBlobStage {
  readonly envelopeHeader: BlobEnvelopeHeaderRecord;
  readonly byteLength: number;
  readonly sha256: string;
  readonly stageId: string;
  readonly storageKey: string;
}

export interface DetachBlobAttachmentInput {
  readonly bindingId: string;
  readonly blobId: string;
  readonly fingerprint: string;
  readonly request: BlobAttachmentDetachRequest;
  /** Used to suppress the committed detach hint on the authoring session. */
  readonly sessionId: string;
  readonly userId: string;
}

export interface BindBlobAttachmentWorkflowResult {
  readonly attachmentTransparencyLeaf: CanonicalTransparencyLeaf | null;
  readonly containerPaths: Readonly<Record<string, readonly string[]>>;
  readonly containerRekeys: readonly AppliedContainerRekey[];
  readonly createdDocumentContentKeyEpoch?: number | undefined;
  readonly linkedContainerIds: readonly string[];
  readonly response: BlobAttachmentBindResponse;
}

export interface BindTransactionResult
  extends BindBlobAttachmentWorkflowResult {
  readonly acceptedOutgoingUpdateIds: readonly string[] | null;
}

export interface DetachBlobAttachmentWorkflowResult {
  readonly attachmentTransparencyLeaf: CanonicalTransparencyLeaf | null;
  readonly containerPaths: Readonly<Record<string, readonly string[]>>;
  readonly containerRekeys: readonly AppliedContainerRekey[];
  readonly linkedContainerIds: readonly string[];
  readonly response: BlobAttachmentDetachResponse;
}
