import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import {
  organizationRosterEntries,
  organizations,
} from "@tearleads/api-shared/schema";
import {
  type DocumentCreateRequest,
  documentCreateSeedSyncRequest,
  type OrganizationProvisioningRequest,
  type ProvisionedDocumentRequest,
} from "@tearleads/validators/request";
import type {
  ContainerCreateWithMetadataDocumentResponse,
  DocumentCreateResponse,
} from "@tearleads/validators/response";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { createDocumentWithExecutor } from "../../documents/mutations";
import { appendProvisionedDocumentInitialUpdate } from "../../documents/mutations/syncDocument";
import { OrganizationProvisioningError } from "./provisionOrganizationError";
import type { ProvisioningVerifiedContext } from "./provisionOrganizationSystemContainers";

interface ProfileProvisioningSigner {
  readonly rootFingerprint: string;
  readonly signingPublicKey: Uint8Array;
}

type ProfileContainer =
  ContainerCreateWithMetadataDocumentResponse["container"];

// The event's own verifier runs later; this only reads the declared id, and
// an empty or missing one reads as "".
const documentEventIdSchema = z.object({ objectId: z.string() });

export function readDocumentCreateRequestId(
  request: DocumentCreateRequest,
): string {
  return documentEventIdSchema.safeParse(request.event).data?.objectId ?? "";
}

/**
 * Creates one provisioning profile document, verifies it landed with the
 * client-declared id and is linked to exactly its profile container, and then
 * records the document id via `recordProfileDocumentId` (which returns false if
 * the row it should update is missing).
 */
async function createInitialProfileDocument(input: {
  labels: {
    containerMismatch: string;
    missingId: string;
    recordNotFound: string;
    responseMismatch: string;
  };
  profileContainer: ProfileContainer;
  provisioningContext?: ProvisioningVerifiedContext | undefined;
  recordProfileDocumentId: (documentId: string) => Promise<boolean>;
  request: ProvisionedDocumentRequest;
  signer: ProfileProvisioningSigner;
  tx: DatabaseTransaction;
  userId: string;
}): Promise<DocumentCreateResponse> {
  const { labels, profileContainer, request, signer, tx, userId } = input;
  const requestDocumentId = readDocumentCreateRequestId(request);
  if (!requestDocumentId) {
    throw new OrganizationProvisioningError(labels.missingId, 400);
  }

  const {
    created,
    linkedContainerIds,
    lockedContainerHeads,
    createdDocumentSeed,
  } = await createDocumentWithExecutor({
    containerTouch: "seed",
    executor: tx,
    fingerprint: signer.rootFingerprint,
    request,
    userId,
    verifiedContainerContext:
      input.provisioningContext?.verifiedContainerContext,
    verifiedPrincipalPolicies:
      input.provisioningContext?.verifiedPrincipalPolicies,
  });
  if (created.id !== requestDocumentId) {
    throw new OrganizationProvisioningError(labels.responseMismatch, 400);
  }
  if (
    linkedContainerIds.length !== 1 ||
    linkedContainerIds[0] !== profileContainer.containerId
  ) {
    throw new OrganizationProvisioningError(labels.containerMismatch, 400);
  }

  await appendProvisionedDocumentInitialUpdate({
    documentId: created.id,
    executor: tx,
    fingerprint: signer.rootFingerprint,
    lockedContainerHeads,
    createdDocumentSeed,
    request: documentCreateSeedSyncRequest(request, request.initialSync),
    signingPublicKey: signer.signingPublicKey,
    userId,
  });

  if (!(await input.recordProfileDocumentId(created.id))) {
    throw new OrganizationProvisioningError(labels.recordNotFound, 500);
  }
  return created;
}

export async function createInitialRosterProfileDocument(
  tx: DatabaseTransaction,
  input: OrganizationProvisioningRequest,
  signer: ProfileProvisioningSigner,
  profileContainer: ProfileContainer | null,
  provisioningContext?: ProvisioningVerifiedContext,
): Promise<DocumentCreateResponse | null> {
  if (!input.initialRosterProfileDocument) {
    return null;
  }
  if (!profileContainer) {
    throw new OrganizationProvisioningError(
      "Initial roster profile document requires a profile container",
      400,
    );
  }

  return createInitialProfileDocument({
    labels: {
      containerMismatch:
        "Initial roster profile document does not match roster profile container",
      missingId: "Initial roster profile document id is unavailable",
      recordNotFound: "Initial roster entry not found",
      responseMismatch:
        "Initial roster profile response does not match request",
    },
    profileContainer,
    provisioningContext,
    recordProfileDocumentId: async (documentId) => {
      const [rosterEntry] = await tx
        .update(organizationRosterEntries)
        .set({ profileDocumentId: documentId, updatedAt: new Date() })
        .where(
          and(
            eq(organizationRosterEntries.organizationId, input.organizationId),
            eq(organizationRosterEntries.userId, input.userId),
          ),
        )
        .returning({
          profileDocumentId: organizationRosterEntries.profileDocumentId,
        });
      return rosterEntry !== undefined;
    },
    request: input.initialRosterProfileDocument,
    signer,
    tx,
    userId: input.userId,
  });
}

export async function createInitialOrganizationProfileDocument(
  tx: DatabaseTransaction,
  input: OrganizationProvisioningRequest,
  signer: ProfileProvisioningSigner,
  profileContainer: ProfileContainer,
  provisioningContext?: ProvisioningVerifiedContext,
): Promise<DocumentCreateResponse | null> {
  if (!input.initialOrganizationProfileDocument) {
    return null;
  }

  return createInitialProfileDocument({
    labels: {
      containerMismatch:
        "Initial organization profile document does not match organization metadata container",
      missingId: "Initial organization profile document id is unavailable",
      recordNotFound: "Initial organization not found",
      responseMismatch:
        "Initial organization profile response does not match request",
    },
    profileContainer,
    provisioningContext,
    recordProfileDocumentId: async (documentId) => {
      const [organization] = await tx
        .update(organizations)
        .set({ profileDocumentId: documentId })
        .where(eq(organizations.id, input.organizationId))
        .returning({ profileDocumentId: organizations.profileDocumentId });
      return organization !== undefined;
    },
    request: input.initialOrganizationProfileDocument,
    signer,
    tx,
    userId: input.userId,
  });
}

export function listCommittedProfileUpdateIds(
  input: OrganizationProvisioningRequest,
): string[] {
  return [
    input.initialRosterProfileDocument,
    input.initialOrganizationProfileDocument,
  ].flatMap((request) =>
    request
      ? request.initialSync.outgoingUpdates.map((update) => update.id)
      : [],
  );
}

export function listCommittedCoreMetadataUpdateIds(
  input: OrganizationProvisioningRequest,
): string[] {
  return [
    input.initialRootMetadataDocument.initialSync,
    input.initialRosterProfileContainer?.initialMetadataSync,
    input.initialOrganizationMetadataContainer.initialMetadataSync,
  ].flatMap((initialSync) =>
    initialSync ? initialSync.outgoingUpdates.map((update) => update.id) : [],
  );
}
