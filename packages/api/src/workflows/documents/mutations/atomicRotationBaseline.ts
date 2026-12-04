import type {
  DatabaseSession,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import type { VerifiedDocumentLinkSetManifest } from "@tearleads/crypto";
import { satisfiesVersionVector } from "@tearleads/loro";
import type {
  DocumentLinkSetMutationRequest,
  DocumentOutgoingUpdate,
} from "@tearleads/validators/request";
import { DOCUMENT_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import {
  loadRequestSignerPublicKey,
  outgoingWriteHeaderSigners,
} from "../../signerPublicKey";
import { appendDocumentUpdates } from "./appendOutgoingUpdates";
import {
  committedFrontierAfterBaselineCursor,
  hasCommittedDocumentUpdate,
} from "./committedDocumentUpdates";
import { DocumentMutationError } from "./errors";
import { requireOutgoingBaselineGroup } from "./outgoingBaselineGroup";
import {
  assertStagedBaselineCoversCommittedFrontier,
  lockStagedBaselineForCommit,
  type StagedBaselineCommit,
} from "./stagedBaselineCommit";
import type { DocumentWriteAuthorizationProof } from "./types";

export function requireMutationRotationBaseline(input: {
  readonly eventType: "document.link" | "document.unlink";
  readonly request: DocumentLinkSetMutationRequest;
}) {
  const baseline = input.request.rotationBaseline;
  if (input.request.baselineStageId !== undefined && !baseline) {
    throw new DocumentMutationError(
      "A staged rotation baseline is committed with its final segment",
      400,
    );
  }
  if (input.eventType === "document.link") {
    if (baseline) {
      throw new DocumentMutationError(
        "Document link must not include a rotation baseline",
        400,
      );
    }
    return null;
  }
  // An unlink may omit its rotation baseline only when the document has no
  // committed updates; advanceDocumentLinkSet proves that emptiness under the
  // manifest-head lock before replacing the link set.
  return baseline ?? null;
}

/** What an unlink that names a stage commits it with. */
export function stagedBaselineRequest(input: {
  readonly request: DocumentLinkSetMutationRequest;
  readonly userId: string;
}) {
  const { baselineStageId } = input.request;
  return baselineStageId === undefined
    ? undefined
    : {
        baselineStageId,
        requestContentKeyEpoch: input.request.contentKeyBundle.contentKeyEpoch,
        userId: input.userId,
      };
}

/**
 * Prove that the baseline carried by an unlink is one whole group and covers
 * the committed frontier after its signed cursor. What a group covers is
 * read from its segments' spans. The caller must hold the document
 * manifest-head write lock through this read and the subsequent append; sync
 * writers take the same exclusive lock, so no old-key update can appear
 * between them. The append, in the same transaction, verifies every
 * segment's signature and that its declared fields are the signed ones, and
 * `appendAtomicRotationBaseline` refuses a group it did not insert whole.
 */
export async function assertAtomicRotationBaselineCoversCommittedFrontier(
  executor: DatabaseSession,
  input: {
    readonly baseline: readonly DocumentOutgoingUpdate[];
    readonly documentId: string;
    /** Set when the unlink commits a staged baseline. */
    readonly stage?:
      | {
          readonly baselineStageId: string;
          /** The content-key epoch the unlink opens. */
          readonly requestContentKeyEpoch: number;
          readonly userId: string;
        }
      | undefined;
  },
): Promise<StagedBaselineCommit | null> {
  if (input.stage) {
    // The baseline's earlier segments were staged: the stage and the final
    // segment the unlink carries are held to the group rules together, and
    // the coverage is read from the spans both were walked by.
    const commit = await lockStagedBaselineForCommit(executor, {
      ...input.stage,
      documentId: input.documentId,
      segments: input.baseline,
    });
    await assertStagedBaselineCoversCommittedFrontier(executor, {
      commit,
      documentId: input.documentId,
      uncovered: unlinkRotationBaselineStale,
    });
    return commit;
  }
  const group = await requireOutgoingBaselineGroup({
    documentId: input.documentId,
    segments: input.baseline,
  });
  const committedFrontier = await committedFrontierAfterBaselineCursor(
    executor,
    {
      coversThroughUpdateId: group.coversThroughUpdateId,
      documentId: input.documentId,
    },
  );
  if (!satisfiesVersionVector(group.coverage, committedFrontier)) {
    throw unlinkRotationBaselineStale();
  }
  return null;
}

function unlinkRotationBaselineStale(): DocumentMutationError {
  return new DocumentMutationError(
    "Document unlink rotation baseline is stale",
    409,
    DOCUMENT_MUTATION_ERROR_CODES.unlinkRotationBaselineStale,
  );
}

/**
 * A baseline-less unlink is sound only when the document has no committed
 * updates at all: with an empty committed frontier there is no old-epoch
 * payload a rotation baseline would need to dominate, so rotating the content
 * key without a replayable baseline cannot orphan history. The caller must
 * hold the document manifest-head write lock through this read and the
 * link-set replacement; sync writers take the same exclusive lock, so no
 * update can commit between this emptiness proof and the unlink.
 */
export async function assertBaselinelessUnlinkHasEmptyCommittedFrontier(
  executor: DatabaseSession,
  input: { readonly documentId: string },
): Promise<void> {
  if (await hasCommittedDocumentUpdate(executor, input.documentId)) {
    // Same refusal as a stale baseline: the client's empty-history proof no
    // longer covers the committed frontier, so it proves again and retries.
    throw new DocumentMutationError(
      "Document unlink requires a rotation baseline covering committed updates",
      409,
      DOCUMENT_MUTATION_ERROR_CODES.unlinkRotationBaselineStale,
    );
  }
}

/**
 * Append the unlink's baseline, every segment in index order in one insert.
 * The caller's transaction commits the group with the unlink or not at all.
 * Every segment must be newly inserted: one whose id is committed already
 * would leave the unlink anchored by a group written only in part, so the
 * unlink is refused and rolls back.
 */
export async function appendAtomicRotationBaseline(input: {
  readonly baseline: readonly DocumentOutgoingUpdate[];
  /** The stored commitment of the epoch the unlink opened. */
  readonly contentKeyCommitment: string;
  readonly documentId: string;
  readonly executor: DatabaseTransaction;
  readonly fingerprint: string;
  readonly manifest: VerifiedDocumentLinkSetManifest;
  readonly request: DocumentLinkSetMutationRequest;
  /** The staged baseline the unlink commits ahead of `baseline`, if any. */
  readonly stagedBaseline: StagedBaselineCommit | null;
  readonly userId: string;
  readonly writeAuthorization: DocumentWriteAuthorizationProof;
}): Promise<readonly string[]> {
  const appendResult = await appendDocumentUpdates({
    accessEpoch: input.manifest.state.epoch,
    contentKeyCommitment: input.contentKeyCommitment,
    documentId: input.documentId,
    documentInsertedInTransaction: false,
    executor: input.executor,
    fingerprint: input.fingerprint,
    organizationId: input.manifest.state.organizationId,
    request: {
      authorizingContainerPathRefs: input.request.authorizingContainerPathRefs,
      contentKeyBundle: input.request.contentKeyBundle,
      contentKeyEpoch: input.request.contentKeyBundle.contentKeyEpoch,
      expectedLinkSetManifestHash: input.manifest.manifestHash,
      expectedTargetHash: input.request.contentKeyBundle.targetHash,
      localVersionVector: null,
      outgoingUpdates: [...input.baseline],
      supportsPullPagination: true,
    },
    signingAuthority: {
      kind: "write",
      signingPublicKey: await loadRequestSignerPublicKey(input.executor, {
        signers: outgoingWriteHeaderSigners(input.baseline),
        userId: input.userId,
        error: (message, status) => new DocumentMutationError(message, status),
      }),
    },
    stagedBaseline: input.stagedBaseline,
    userId: input.userId,
    writeAuthorization: input.writeAuthorization,
  });
  if (
    input.baseline.some(
      (segment) => !appendResult.insertedUpdateIds.has(segment.id),
    )
  ) {
    throw new DocumentMutationError(
      "Document rotation baseline was not inserted",
      409,
    );
  }

  return [...appendResult.insertedUpdateIds];
}
