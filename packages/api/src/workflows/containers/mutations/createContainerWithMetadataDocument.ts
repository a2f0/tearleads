import type { ContainerCreateWithMetadataDocumentRequest } from "@tearleads/validators/request";
import {
  type ContainerCreateWithMetadataDocumentResponse,
  DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE,
} from "@tearleads/validators/response";
import { assertOrganizationCanSync } from "../../billing/organizationSyncEligibility";
import {
  commitDocumentCreateSeedInTransaction,
  createDocumentWithExecutor,
  documentCreateSeedResponse,
} from "../../documents/mutations/createDocument";
import { DocumentMutationError } from "../../documents/mutations/errors";
import {
  createContainerWriterProjectionContext,
  seedVerifiedContainerManifestsInContext,
} from "../writerProjection/context";
import { createContainerOutcome } from "./createContainer";
import { ContainerMutationError, toMutationError } from "./errors";
import type { ApiDatabase, AppliedContainerRekey } from "./types";

export interface CreateContainerWithMetadataDocumentInput {
  readonly fingerprint: string;
  readonly request: ContainerCreateWithMetadataDocumentRequest;
  readonly userId: string;
}

export interface ContainerCreateWithMetadataDocumentWorkflowResult {
  readonly containerAncestorIds: readonly string[];
  /** Metadata seed update ids this create inserted, for the update broadcast. */
  readonly insertedMetadataUpdateIds: readonly string[];
  readonly metadataContainerPaths: Readonly<Record<string, readonly string[]>>;
  readonly metadataContainerRekeys: readonly AppliedContainerRekey[];
  /** The metadata document's linked containers, for the update broadcast. */
  readonly metadataLinkedContainerIds: readonly string[];
  readonly response: ContainerCreateWithMetadataDocumentResponse;
}

/** The mutation verifier already enforces signed root-child and admin authority. */
export function assertContainerSystemSlot(
  container: ContainerCreateWithMetadataDocumentResponse["container"],
  slot: string | null,
): void {
  if ((container.systemSlot ?? null) !== slot) {
    throw new ContainerMutationError(
      "System slot does not match the signed container state",
      400,
    );
  }
}

async function finalizeCreateContainerWithMetadataResult(
  db: ApiDatabase,
  txResult: {
    readonly containerAncestorIds: readonly string[];
    readonly metadataContainerPaths: Readonly<
      Record<string, readonly string[]>
    >;
    readonly metadataContainerRekeys: readonly AppliedContainerRekey[];
    readonly metadataLinkedContainerIds: readonly string[];
    readonly response: ContainerCreateWithMetadataDocumentResponse;
    readonly seed: Awaited<
      ReturnType<typeof commitDocumentCreateSeedInTransaction>
    >;
  },
): Promise<ContainerCreateWithMetadataDocumentWorkflowResult> {
  const {
    containerAncestorIds,
    metadataContainerPaths,
    metadataContainerRekeys,
    metadataLinkedContainerIds,
    response,
    seed,
  } = txResult;
  if (!seed) {
    return {
      containerAncestorIds,
      insertedMetadataUpdateIds: [],
      metadataContainerPaths,
      metadataContainerRekeys,
      metadataLinkedContainerIds,
      response,
    };
  }
  return {
    containerAncestorIds,
    insertedMetadataUpdateIds: seed.insertedUpdateIds,
    metadataContainerPaths,
    metadataContainerRekeys,
    metadataLinkedContainerIds,
    response: {
      ...response,
      metadataDocument: {
        ...response.metadataDocument,
        initialSync: await documentCreateSeedResponse(db, seed),
      },
    },
  };
}

export async function runCreateContainerWithMetadataDocumentWorkflow(
  db: ApiDatabase,
  input: CreateContainerWithMetadataDocumentInput,
): Promise<ContainerCreateWithMetadataDocumentWorkflowResult> {
  try {
    const txResult = await db.transaction(async (tx) => {
      const {
        ancestorIds: containerAncestorIds,
        metadataDocumentId,
        parentContainerPath,
        response: container,
        verifiedManifest,
        verifiedPrincipalPolicies,
      } = await createContainerOutcome({
        executor: tx,
        fingerprint: input.fingerprint,
        request: input.request.container,
        userId: input.userId,
      });
      assertContainerSystemSlot(container, input.request.systemSlot ?? null);

      const verifiedContainerContext = createContainerWriterProjectionContext(
        tx,
        verifiedPrincipalPolicies,
      );
      seedVerifiedContainerManifestsInContext(verifiedContainerContext, [
        ...(parentContainerPath ?? []),
        verifiedManifest,
      ]);

      const {
        containerPaths: metadataContainerPaths,
        containerRekeys: metadataContainerRekeys,
        created: metadataDocument,
        linkedContainerIds,
        lockedContainerHeads,
        createdDocumentSeed,
      } = await createDocumentWithExecutor({
        containerTouch: input.request.initialMetadataSync ? "seed" : "create",
        executor: tx,
        fingerprint: input.fingerprint,
        request: input.request.metadataDocument,
        userId: input.userId,
        verifiedContainerContext,
        verifiedPrincipalPolicies,
      });
      if (metadataDocument.id !== metadataDocumentId) {
        throw new ContainerMutationError(
          "Metadata document does not match container metadata state",
          400,
        );
      }

      await assertOrganizationCanSync(
        tx,
        container.organizationId,
        input.userId,
      );

      return {
        containerAncestorIds,
        metadataContainerPaths,
        metadataContainerRekeys,
        metadataLinkedContainerIds: linkedContainerIds,
        response: { container, metadataDocument },
        seed: await commitDocumentCreateSeedInTransaction({
          documentId: metadataDocument.id,
          executor: tx,
          fingerprint: input.fingerprint,
          lockedContainerHeads,
          createdDocumentSeed,
          create: input.request.metadataDocument,
          seed: input.request.initialMetadataSync,
          syncEligibleOrganizationId: container.organizationId,
          userId: input.userId,
        }),
      };
    });
    return await finalizeCreateContainerWithMetadataResult(db, txResult);
  } catch (error) {
    const containerMutationError = toMutationError(error);
    if (containerMutationError) {
      throw containerMutationError;
    }
    // The metadata-document write can fail with a documents-domain error;
    // surface it as a ContainerMutationError so callers of the container
    // workflow only ever deal with the container error type.
    if (error instanceof DocumentMutationError) {
      throw new ContainerMutationError(error.message, error.status, {
        ...(error.code === undefined ||
        error.code === DOCUMENT_SYNC_CONTENT_KEY_EPOCH_AHEAD_ERROR_CODE
          ? {}
          : { code: error.code }),
        error: error.message,
      });
    }

    throw error;
  }
}
