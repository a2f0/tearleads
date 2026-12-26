import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  containers,
  documents,
  organizationBilling,
  organizations,
} from "@tearleads/api-shared/schema";
import { organizationReplacementSigningBytes, sign } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import type {
  DocumentCreateRequest,
  DocumentSyncRequest,
  ProvisionedDocumentRequest,
} from "@tearleads/validators/request";
import { isDocumentSyncResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { routeApp } from "../../../src/routeApp";
import { registerAndAuthenticateWithOrganization } from "../registerUser";

export function provisionedDocumentObjectId(
  request: Pick<DocumentCreateRequest, "event">,
): string {
  const documentId = Reflect.get(request.event, "objectId");
  if (typeof documentId !== "string") {
    throw new Error("expected provisioned document id");
  }
  return documentId;
}

export async function createPurgedOrganizationActor(): Promise<{
  readonly oldOrganizationId: string;
  readonly user: TestUser;
}> {
  const user = createTestUser();
  const oldOrganizationId = await registerAndAuthenticateWithOrganization(user);
  await db
    .update(organizationBilling)
    .set({ purgedAt: new Date(), status: "purged" })
    .where(eq(organizationBilling.organizationId, oldOrganizationId));
  return { oldOrganizationId, user };
}

export function postCreateOrganization(
  app: Pick<typeof routeApp, "request">,
  user: Pick<TestUser, "token">,
  body: unknown,
): Promise<Response> | Response {
  return app.request("/organizations", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${user.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

export async function expectOrganizationProvisioningRolledBack(input: {
  readonly containerId?: string;
  readonly documentId?: string;
  readonly organizationId: string;
}): Promise<void> {
  const orgRows = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, input.organizationId));
  expect(orgRows).toHaveLength(0);
  if (input.containerId !== undefined) {
    const containerRows = await db
      .select({ id: containers.id })
      .from(containers)
      .where(eq(containers.id, input.containerId));
    expect(containerRows).toHaveLength(0);
  }
  if (input.documentId !== undefined) {
    const documentRows = await db
      .select({ id: documents.id })
      .from(documents)
      .where(eq(documents.id, input.documentId));
    expect(documentRows).toHaveLength(0);
  }
}

export async function expectProvisionedDocumentSyncReadable(input: {
  readonly contentKeyBundle: Pick<
    ProvisionedDocumentRequest["contentKeyBundle"],
    "contentKeyEpoch" | "linkSetManifestHash" | "targetHash"
  >;
  readonly documentId: string;
  readonly initialUpdate: {
    readonly encryptedData: string;
    readonly id: string;
    readonly partialEndVersionVector: string | null | undefined;
    readonly partialStartVersionVector: string | null | undefined;
  };
  readonly user: Pick<TestUser, "token">;
  readonly verifyCaughtUp?: boolean;
}): Promise<void> {
  const readRequest: DocumentSyncRequest = {
    contentKeyEpoch: input.contentKeyBundle.contentKeyEpoch,
    expectedLinkSetManifestHash: input.contentKeyBundle.linkSetManifestHash,
    expectedTargetHash: input.contentKeyBundle.targetHash,
    localVersionVector: null,
    outgoingUpdates: [],
    supportsPullPagination: true,
  };
  const syncPost = (body: DocumentSyncRequest) =>
    routeApp.request(`/documents/${input.documentId}/sync`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.user.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
  const response = await syncPost(readRequest);
  expect(response.status).toBe(200);
  const sync: unknown = await response.json();
  if (!isDocumentSyncResponse(sync)) {
    throw new Error("expected document sync response");
  }
  expect(sync.updates).toHaveLength(1);
  expect(sync.updates[0]?.id).toBe(input.initialUpdate.id);
  expect(sync.updates[0]?.encryptedData).toBe(
    input.initialUpdate.encryptedData,
  );
  if (!input.verifyCaughtUp) {
    return;
  }
  expect(sync.updates[0]?.partialStartVersionVector).toBe(
    input.initialUpdate.partialStartVersionVector ?? undefined,
  );
  expect(sync.updates[0]?.partialEndVersionVector).toBe(
    input.initialUpdate.partialEndVersionVector ?? undefined,
  );
  const caughtUpResponse = await syncPost({
    ...readRequest,
    localVersionVector: input.initialUpdate.partialEndVersionVector ?? null,
  });
  expect(caughtUpResponse.status).toBe(200);
  const caughtUpSync: unknown = await caughtUpResponse.json();
  if (!isDocumentSyncResponse(caughtUpSync)) {
    throw new Error("expected caught-up document sync response");
  }
  expect(caughtUpSync.updates).toHaveLength(0);
}

export function signReplacementAuthorizationProof<
  T extends Parameters<typeof organizationReplacementSigningBytes>[0],
>(proof: T, signingPrivateKey: Uint8Array): T & { signature: string } {
  return {
    ...proof,
    signature: bytesToBase64(
      sign(organizationReplacementSigningBytes(proof), signingPrivateKey),
    ),
  };
}
