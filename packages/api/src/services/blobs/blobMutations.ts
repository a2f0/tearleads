import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import type {
  BlobAttachmentBindResponse,
  BlobAttachmentDetachResponse,
  TransparencyProofEnvelope,
} from "@tearleads/validators/response";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import { uniqueSortedStrings } from "../../utils/array";
import { publishBestEffort } from "../../utils/publishBestEffort";
import {
  type BindBlobAttachmentInput,
  BlobMutationError,
  type DetachBlobAttachmentInput,
  type PrevalidatedMultipartBlobStage,
  runBindBlobAttachmentWorkflow,
  runDetachBlobAttachmentWorkflow,
} from "../../workflows/blobs/mutations";
import { loadOwnedActiveBlobStage } from "../../workflows/blobs/stageAccess";
import { publishAppliedContainerRekeyEvents } from "../containers/rekeyEvents";
import type { ApiServiceRuntime } from "../runtime";
import { resolveAttachmentMutationTransparencyProof } from "../transparency/attachmentProofAttachment";
import * as contentHeadLeaves from "../transparency/contentHeadLeaves";
import { wrapPostCommitProofError } from "../transparency/proofAttachment";
import {
  createDeferredEnvelopeReader,
  summarizeBlobEnvelopeStage,
} from "./blobEnvelopeStage";
import {
  MultipartBlobStageError,
  toMultipartBlobStageError,
} from "./multipartStageAccess";
import { completeOwnedMultipartStage } from "./multipartStageCompletion";

export { BlobMutationError } from "../../workflows/blobs/mutations";

type AttachmentMutationOrigin = {
  readonly sessionId: string;
  readonly userId: string;
};

function toMutablePaths(
  containerPaths: Readonly<Record<string, readonly string[]>> | undefined,
): Record<string, string[]> | undefined {
  if (!containerPaths) return undefined;
  return Object.fromEntries(
    Object.entries(containerPaths).map(([id, path]) => [id, [...path]]),
  );
}

export function createAttachmentBindDocumentEvent(input: {
  /** Containers of the bind's resolved KEK targets. */
  readonly containerIds: readonly string[];
  readonly containerPaths?:
    | Readonly<Record<string, readonly string[]>>
    | undefined;
  readonly origin: AttachmentMutationOrigin;
  readonly response: Pick<
    BlobAttachmentBindResponse,
    "documentId" | "documentSync"
  >;
}): PublishedRealtimeEvent {
  const updateIds = input.response.documentSync?.acceptedOutgoingUpdateIds;
  const containerPaths = toMutablePaths(input.containerPaths);
  return {
    type: "document_update_created",
    containerIds: uniqueSortedStrings(input.containerIds),
    ...(containerPaths === undefined ? {} : { containerPaths }),
    documentId: input.response.documentId,
    // A carried document sync names its update, as a sync's event does.
    ...(updateIds ? { updateIds: [...updateIds] } : {}),
    // Tag the authoring session so the ws router does not echo this bind back
    // over the author's own socket, the same way document sync events are
    // tagged (routes/documents/mutations.ts). The router strips `origin` before
    // forwarding, so it never reaches any client. A peer still receives the
    // event (no updateIds) and correctly treats it as a lossy hint to pull.
    origin: input.origin,
  };
}

export function createAttachmentDetachDocumentEvent(input: {
  readonly containerIds: readonly string[];
  readonly containerPaths?:
    | Readonly<Record<string, readonly string[]>>
    | undefined;
  readonly origin: AttachmentMutationOrigin;
  readonly response: Pick<BlobAttachmentDetachResponse, "documentId">;
}): PublishedRealtimeEvent {
  const containerPaths = toMutablePaths(input.containerPaths);
  return {
    type: "document_update_created",
    containerIds: uniqueSortedStrings(input.containerIds),
    ...(containerPaths === undefined ? {} : { containerPaths }),
    documentId: input.response.documentId,
    origin: input.origin,
  };
}

export async function publishAttachmentDocumentEvent(input: {
  readonly event: PublishedRealtimeEvent;
  readonly publish: ApiServiceRuntime["eventPublisher"]["publish"];
}): Promise<void> {
  await publishBestEffort(
    input.publish,
    input.event,
    "attachment document event",
  );
}

// Binding completes the stage: the parts the store holds are assembled and the
// object's exact length and SHA-256 verified against the stage before anything
// is promoted. A refusal keeps its status; an unexpected failure propagates.
async function completeStagedUpload(
  runtime: ApiServiceRuntime,
  stage: Parameters<typeof completeOwnedMultipartStage>[1],
  reader: Parameters<typeof completeOwnedMultipartStage>[2],
): ReturnType<typeof completeOwnedMultipartStage> {
  try {
    return await completeOwnedMultipartStage(runtime, stage, reader);
  } catch (error) {
    const stageError =
      error instanceof MultipartBlobStageError
        ? error
        : toMultipartBlobStageError(error);
    if (stageError === null || stageError.status === 500) {
      throw error;
    }
    throw new BlobMutationError(stageError.message, stageError.status);
  }
}

// One read of the object per bind: the completion that assembles it digests
// it while the envelope header is observed, so only a stage completed by an
// earlier bind is read here.
async function readStagedEnvelope(
  runtime: ApiServiceRuntime,
  stage: Parameters<typeof completeOwnedMultipartStage>[1],
) {
  const envelope = createDeferredEnvelopeReader();
  const assembled = await completeStagedUpload(runtime, stage, envelope);
  if (assembled !== null) {
    return { ...assembled, envelopeHeader: envelope.judge(assembled) };
  }
  const objectStream = await runtime.blobObjectStore.getObjectStream(
    stage.storageKey,
  );
  if (objectStream === null) {
    throw new BlobMutationError("Blob staged bytes are missing", 409);
  }
  return summarizeBlobEnvelopeStage(objectStream);
}

async function prevalidateMultipartBlobStage(
  runtime: ApiServiceRuntime,
  input: BindBlobAttachmentInput,
): Promise<PrevalidatedMultipartBlobStage | null> {
  const stagedBlob = input.request.stagedBlob;
  if (!stagedBlob) {
    return null;
  }

  const stage = await loadOwnedActiveBlobStage(runtime.db, {
    error: (message, status) => new BlobMutationError(message, status),
    stageId: stagedBlob.stageId,
    userId: input.userId,
  });

  const objectSummary = await readStagedEnvelope(runtime, stage);
  if (objectSummary.byteLength !== stage.byteLength) {
    throw new BlobMutationError(
      "Blob byteLength does not match staged bytes",
      409,
    );
  }
  if (objectSummary.sha256 !== stage.sha256) {
    throw new BlobMutationError("Blob sha256 does not match staged bytes", 409);
  }

  return {
    byteLength: stage.byteLength,
    envelopeHeader: objectSummary.envelopeHeader,
    sha256: stage.sha256,
    stageId: stage.id,
    storageKey: stage.storageKey,
  };
}

async function finalizeAttachmentMutation<TResponse extends object>(
  runtime: ApiServiceRuntime,
  input: {
    readonly attachmentLeaf: Parameters<
      typeof resolveAttachmentMutationTransparencyProof
    >[1]["attachmentLeaf"];
    readonly containerRekeys: readonly (Parameters<
      typeof publishAppliedContainerRekeyEvents
    >[0]["containerRekeys"][number] & {
      readonly response: {
        readonly manifestHead: { readonly manifestHash: string };
      };
    })[];
    readonly createdDocumentDekRef?: Parameters<
      typeof resolveAttachmentMutationTransparencyProof
    >[1]["createdDocumentDekRef"];
    readonly enrichAfterPublish?: () => Promise<{
      readonly extraLeaves: Parameters<
        typeof resolveAttachmentMutationTransparencyProof
      >[1]["extraLeaves"];
      readonly response: TResponse;
    }>;
    readonly event: PublishedRealtimeEvent;
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
    readonly origin: AttachmentMutationOrigin;
    readonly response: TResponse;
  },
): Promise<
  TResponse & { readonly transparencyProof?: TransparencyProofEnvelope }
> {
  await publishAppliedContainerRekeyEvents({
    containerRekeys: input.containerRekeys,
    label: "attachment container rekey notification",
    origin: input.origin,
    publish: runtime.eventPublisher.publish,
  });
  await publishAttachmentDocumentEvent({
    event: input.event,
    publish: runtime.eventPublisher.publish,
  });
  let enrichedResponse = input.response;
  let extraLeaves:
    | Parameters<
        typeof resolveAttachmentMutationTransparencyProof
      >[1]["extraLeaves"]
    | undefined;
  if (input.enrichAfterPublish) {
    try {
      const enriched = await input.enrichAfterPublish();
      enrichedResponse = enriched.response;
      extraLeaves = enriched.extraLeaves;
    } catch (error) {
      throw wrapPostCommitProofError(error);
    }
  }
  const transparencyProof = await resolveAttachmentMutationTransparencyProof(
    runtime,
    {
      attachmentLeaf: input.attachmentLeaf,
      containerRekeyManifestHashes: input.containerRekeys.map(
        (rekey) => rekey.response.manifestHead.manifestHash,
      ),
      ...(input.createdDocumentDekRef === undefined
        ? {}
        : { createdDocumentDekRef: input.createdDocumentDekRef }),
      ...(extraLeaves && extraLeaves.length > 0 ? { extraLeaves } : {}),
    },
    { knownCheckpoints: input.knownCheckpoints },
  );
  return transparencyProof === undefined
    ? enrichedResponse
    : { ...enrichedResponse, transparencyProof };
}

export async function bindBlobAttachment(
  runtime: ApiServiceRuntime,
  input: BindBlobAttachmentInput & {
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
  },
): Promise<BlobAttachmentBindResponse> {
  const { knownCheckpoints, ...workflowInput } = input;
  const prevalidatedMultipartStage = await prevalidateMultipartBlobStage(
    runtime,
    workflowInput,
  );

  const result = await runBindBlobAttachmentWorkflow(runtime.db, {
    ...workflowInput,
    prevalidatedMultipartStage,
  });
  const origin = {
    sessionId: workflowInput.sessionId,
    userId: workflowInput.userId,
  };
  const documentContentKeyEpoch =
    result.createdDocumentContentKeyEpoch ??
    workflowInput.request.documentSync?.contentKeyBundle?.contentKeyEpoch;
  const docSyncSeed = result.response.documentSync;
  return finalizeAttachmentMutation(runtime, {
    attachmentLeaf: result.attachmentTransparencyLeaf,
    containerRekeys: result.containerRekeys,
    ...(documentContentKeyEpoch === undefined
      ? {}
      : {
          createdDocumentDekRef: {
            contentKeyEpoch: documentContentKeyEpoch,
            documentId: result.response.documentId,
          },
        }),
    ...(docSyncSeed === undefined
      ? {}
      : {
          enrichAfterPublish: async () => {
            const enriched =
              await contentHeadLeaves.enrichDocumentSeedWithContentHeads(
                runtime,
                docSyncSeed,
                { postCommit: true },
              );
            return {
              extraLeaves: enriched.leaves,
              response: { ...result.response, documentSync: enriched.seed },
            };
          },
        }),
    event: createAttachmentBindDocumentEvent({
      containerIds: result.linkedContainerIds,
      containerPaths: result.containerPaths,
      origin,
      response: result.response,
    }),
    knownCheckpoints,
    origin,
    response: result.response,
  });
}

export async function detachBlobAttachment(
  runtime: ApiServiceRuntime,
  input: DetachBlobAttachmentInput & {
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
  },
): Promise<BlobAttachmentDetachResponse> {
  const { knownCheckpoints, ...workflowInput } = input;
  const result = await runDetachBlobAttachmentWorkflow(
    runtime.db,
    workflowInput,
  );
  const origin = {
    sessionId: workflowInput.sessionId,
    userId: workflowInput.userId,
  };
  return finalizeAttachmentMutation(runtime, {
    attachmentLeaf: result.attachmentTransparencyLeaf,
    containerRekeys: result.containerRekeys,
    event: createAttachmentDetachDocumentEvent({
      containerIds: result.linkedContainerIds,
      containerPaths: result.containerPaths,
      origin,
      response: result.response,
    }),
    knownCheckpoints,
    origin,
    response: result.response,
  });
}
