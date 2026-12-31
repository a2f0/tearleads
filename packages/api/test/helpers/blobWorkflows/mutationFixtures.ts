import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { attachmentBindings, blobs } from "@tearleads/api-shared/schema";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import type { BlobAttachmentBindRequest } from "@tearleads/validators/request";
import {
  type ContainerMutationResponse,
  isContainerCreateWithMetadataDocumentResponse,
  isContainerMutationResponse,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { createMiddleware } from "hono/factory";
import invariant from "invariant";
import type { SessionEnv } from "../../../src/middleware/session";
import { createRouteApp, routeApp } from "../../../src/routeApp";
import { promoteStagedBlobIfPresent } from "../../../src/workflows/blobs/mutations/persistence";
import { authenticate } from "../authenticate";
import { blobAttachmentTestRuntime } from "../blobs/blobAttachmentKit";
import { withMetadataDocumentForCreate } from "../containers/containerCreateRequests";
import { buildContainerGrantRequest } from "../containers/containerGrantMutation";
import { buildChildCreateRequest } from "../containers/containerMutationArtifactKit";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  kekStateFromContainerResponse,
  type StoredRootFixture,
} from "../keyingWriterProjectionKit";
import { registerUser } from "../registerUser";

export async function registerAndAuthenticateUsers(
  ...users: readonly TestUser[]
): Promise<void> {
  for (const user of users) {
    await registerUser(user);
    await authenticate(user);
  }
}

export async function postContainerMutationJson(
  user: TestUser,
  path: string,
  body: unknown,
): Promise<ContainerMutationResponse> {
  const response = await routeApp.request(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${user.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  expect(response.status).toBe(200);
  const json = await response.json();
  invariant(isContainerMutationResponse(json), "expected container response");
  return json;
}

/** A child of `root` shared with `recipient` at `accessLevel`. */
async function createSharedChildContainer(input: {
  readonly accessLevel: "read" | "write";
  readonly owner: TestUser;
  readonly recipient: TestUser;
  readonly root: StoredRootFixture;
}): Promise<ContainerMutationResponse> {
  const { owner, root } = input;
  const createdResponse = await routeApp.request(
    "/containers/with-metadata-document",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        await withMetadataDocumentForCreate({
          container: await buildChildCreateRequest({ root, signer: owner }),
          parent: root.bundle,
          signer: owner,
        }),
      ),
    },
  );
  expect(createdResponse.status).toBe(200);
  const createdJson = await createdResponse.json();
  invariant(
    isContainerCreateWithMetadataDocumentResponse(createdJson),
    "expected container response",
  );
  const child = createdJson.container;
  const previous = await accessManifestFromContainerResponse(child);
  return postContainerMutationJson(
    owner,
    `/containers/${child.containerId}/share`,
    await buildContainerGrantRequest({
      accessLevel: input.accessLevel,
      parentKekState: root.kekState,
      previous,
      previousContainerPath: [root.bundle, previous],
      previousKekState: await kekStateFromContainerResponse(child),
      recipient: input.recipient,
      signer: owner,
    }),
  );
}

export async function asContainerDestination(
  root: StoredRootFixture,
  shared: ContainerMutationResponse,
) {
  return {
    ...root,
    bundle: await accessManifestFromContainerResponse(shared),
    kekState: await kekStateFromContainerResponse(shared),
  };
}

export async function expectSingleBlobAndBindingDocument(
  blobId: string,
  expectedDocumentId: string,
): Promise<void> {
  const bindingRows = await db
    .select({ documentId: attachmentBindings.documentId })
    .from(attachmentBindings)
    .where(eq(attachmentBindings.blobId, blobId));
  expect(bindingRows).toEqual([{ documentId: expectedDocumentId }]);
  const blobRows = await db
    .select({ id: blobs.id })
    .from(blobs)
    .where(eq(blobs.id, blobId));
  expect(blobRows).toEqual([{ id: blobId }]);
}

export async function expectStagedPromotionRejection(input: {
  readonly blobId: string;
  readonly expectedOrganizationId: string;
  readonly message: string;
  readonly request: BlobAttachmentBindRequest;
  readonly status: number;
}): Promise<void> {
  await expect(
    db.transaction((executor) =>
      promoteStagedBlobIfPresent({
        blobId: input.blobId,
        executor,
        expectedOrganizationId: input.expectedOrganizationId,
        prevalidatedMultipartStage: null,
        request: input.request,
        userId: crypto.randomUUID(),
      }),
    ),
  ).rejects.toMatchObject({ message: input.message, status: input.status });
}

export async function createSharedAuthorityActors(
  childSpecs: readonly ("read" | "write")[],
) {
  const owner = createTestUser();
  const collaborator = createTestUser();
  await registerAndAuthenticateUsers(owner, collaborator);
  let root = await bootstrapRoot(owner);
  const children: ContainerMutationResponse[] = [];
  for (const accessLevel of childSpecs) {
    children.push(
      await createSharedChildContainer({
        accessLevel,
        owner,
        recipient: collaborator,
        root,
      }),
    );
  }
  root = await bootstrapRoot(owner);
  return { children, collaborator, owner, root };
}

export async function loadBlobDereferencedAt(
  blobId: string,
): Promise<Date | null | undefined> {
  const [blob] = await db
    .select({ dereferencedAt: blobs.dereferencedAt })
    .from(blobs)
    .where(eq(blobs.id, blobId));
  return blob?.dereferencedAt;
}

export function createAuthenticatedBlobRouteApp(
  owner: TestUser,
  sessionId: string,
) {
  return createRouteApp({
    requireAuth: createMiddleware<SessionEnv>(async (c, next) => {
      c.set("session", {
        createdAt: Date.now(),
        deviceId: null,
        fingerprint: owner.fingerprint,
        id: sessionId,
        ipAddresses: [],
        lastActiveAt: Date.now(),
        lastActiveIp: null,
        twoFactorRequiredOrganizationIds: [],
        twoFactorVerified: false,
        userId: owner.userId,
      });
      return next();
    }),
    runtime: blobAttachmentTestRuntime,
  });
}
