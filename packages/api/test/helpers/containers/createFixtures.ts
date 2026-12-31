import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { containerMetadataDocuments } from "@tearleads/api-shared/schema";
import type { VerifiedPrincipalPolicy } from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import {
  type ContainerCreateWithMetadataDocumentResponse,
  isContainerCreateWithMetadataDocumentResponse,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import {
  bootstrapRoot,
  type StoredRootFixture,
} from "../keyingWriterProjectionKit";
import { principalPolicyRefs } from "../principals/principalPolicyRefs";
import { registeredUser } from "../registerUser";
import {
  buildCreateRequest,
  withMetadataDocumentForCreate,
} from "./containerCreateRequests";
import { asVerifiedContainerManifest } from "./containerEventWire";
import { postJson } from "./containerMutationRoutes";
import {
  type StoredContainerMutation,
  withStoredContainerMutation,
} from "./storedContainerMutation";

export interface OwnerRootFixture {
  readonly organizationId: string;
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
}

/** Registers and authenticates a user and bootstraps their root container. */
export async function arrangeOwnerRoot(): Promise<OwnerRootFixture> {
  const owner = await registeredUser();
  const root = await bootstrapRoot(owner);
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;
  return { organizationId, owner, root };
}

type BuildCreateInput = Parameters<typeof buildCreateRequest>[0];

export type CompositeCreateInput = Omit<BuildCreateInput, "containerId"> & {
  readonly containerId?: string;
  readonly principalPolicies?: readonly VerifiedPrincipalPolicy[];
};

export async function buildCompositeCreatePayload(input: CompositeCreateInput) {
  const {
    containerId = crypto.randomUUID(),
    principalPolicies,
    ...createInput
  } = input;
  const container = await buildCreateRequest({ ...createInput, containerId });
  if (principalPolicies !== undefined) {
    container.principalPolicyRefs = principalPolicyRefs(principalPolicies);
  }
  const payload = await withMetadataDocumentForCreate({
    container,
    parent: input.parent,
    ...(input.parentContainerPath === undefined
      ? {}
      : { parentContainerPath: input.parentContainerPath }),
    signer: input.signer,
  });
  const metadataDocumentId = (
    container.body as { readonly metadataDocumentId: string }
  ).metadataDocumentId;
  return { containerId, metadataDocumentId, payload };
}

export function postCompositeCreateRequest(
  request: unknown,
  token: string,
): Promise<Response> {
  return postJson({
    path: "/containers/with-metadata-document",
    request,
    token,
  });
}

export async function postCompositeCreate(input: CompositeCreateInput) {
  const built = await buildCompositeCreatePayload(input);
  const response = await postCompositeCreateRequest(
    built.payload,
    input.signer.token,
  );
  return { ...built, response };
}

export async function createCompositeContainer(
  input: CompositeCreateInput,
): Promise<{
  readonly body: ContainerCreateWithMetadataDocumentResponse;
  readonly container: StoredContainerMutation;
  readonly containerId: string;
  readonly metadataDocumentId: string;
}> {
  const { containerId, metadataDocumentId, response } =
    await postCompositeCreate(input);
  expect(response.status).toBe(200);
  const body = await response.json();
  expect(isContainerCreateWithMetadataDocumentResponse(body)).toBe(true);
  if (!isContainerCreateWithMetadataDocumentResponse(body)) {
    throw new Error("Expected composite container metadata response");
  }
  return {
    body,
    container: await withStoredContainerMutation(body.container),
    containerId,
    metadataDocumentId,
  };
}

export async function loadContainerMetadataBinding(containerId: string) {
  const [binding] = await db
    .select({
      containerId: containerMetadataDocuments.containerId,
      documentId: containerMetadataDocuments.documentId,
    })
    .from(containerMetadataDocuments)
    .where(eq(containerMetadataDocuments.containerId, containerId))
    .limit(1);
  return binding;
}

export async function expectSystemSlotTakenTwice(
  buildRequest: () => Promise<unknown>,
  token: string,
): Promise<void> {
  const statuses: number[] = [];
  let refusal: unknown = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await postCompositeCreateRequest(
      await buildRequest(),
      token,
    );
    statuses.push(response.status);
    if (response.status === 409) {
      refusal = await response.json();
    }
  }
  expect(statuses).toEqual([200, 409]);
  expect(refusal).toEqual({
    error: "Container system slot is already taken",
    systemSlotTaken: true,
  });
}
