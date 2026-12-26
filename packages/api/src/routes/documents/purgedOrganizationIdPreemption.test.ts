import { expect, test } from "bun:test";
import type { TestUser } from "@tearleads/test-utils";
import {
  createOrganizationRequestBody,
  submitCreateOrganization,
} from "../../../test/helpers/api";
import {
  buildCreateRequest,
  buildMetadataDocumentCreateRequest,
} from "../../../test/helpers/containerCreateRequests";
import { postJson } from "../../../test/helpers/containerMutationRoutes";
import { postChildContainerWithMetadataDocument } from "../../../test/helpers/documents/routeFixtures";
import { createDocumentRequest } from "../../../test/helpers/keyingWriterProjectionDocument";
import {
  asVerifiedContainerManifest,
  registeredRoot,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { addOrganizationMember } from "../../../test/helpers/organizationMembership";
import {
  createPureApiChild,
  fetchContainerProjection,
  sharePureApiContainer,
} from "../../../test/helpers/pureApiContainerOps";
import {
  type Preemption,
  purgeAndRecover,
  type Recovery,
  storedContainerOrganization,
  storedDocumentOrganization,
} from "../../../test/helpers/purgedOrganizationRecovery";
import { registeredUser } from "../../../test/helpers/registerUser";

const DOCUMENT_RESERVED = `{"error":"Document ID is reserved for its purged organization's recovery"}`;
const CONTAINER_RESERVED = `{"error":"Container ID is reserved for its purged organization's recovery"}`;

async function registerMallory() {
  const { owner: mallory, root } = await registeredRoot();
  const organizationId = asVerifiedContainerManifest(root.bundle).state
    .organizationId;
  return { mallory, organizationId, root };
}

/** The owner's devices recover both ids into the replacement. */
async function expectOwnerRecovers(recovery: Recovery): Promise<void> {
  expect(await recovery.device.recreateFolder()).not.toBeNull();
  expect(await storedContainerOrganization(recovery.folderId)).toBe(
    recovery.organization.organizationId,
  );
  const recovered = await recovery.device.attempt();
  expect(recovered?.documentId).toBe(recovery.documentId);
  expect(await storedDocumentOrganization(recovery.documentId)).toBe(
    recovery.organization.organizationId,
  );
  expect(recovery.device.terminalFailures).toEqual([]);
}

/**
 * Mallory's create of the purged document id, through the logging server.
 * The reserved-id refusal carries no adoptable code (terminal 409 without `code`).
 */
async function expectSquatRefused(
  input: Preemption & {
    readonly containerId: string;
    readonly mallory: TestUser;
  },
): Promise<void> {
  input.responses.length = 0;
  const containerProj = await fetchContainerProjection(
    input.mallory,
    input.containerId,
  );
  const request = await createDocumentRequest({
    containerPath: containerProj.path,
    documentId: input.documentId,
    owner: input.mallory,
    root: {
      bundle: containerProj.bundle,
      kekState: containerProj.kekState,
      principalPolicies: [],
    },
  });
  const response = await fetch(`${input.serverOrigin}/documents`, {
    body: JSON.stringify(request),
    headers: {
      Authorization: `Bearer ${input.mallory.token}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
  expect(response.status).toBe(409);
  const body = (await response.json()) as Record<string, unknown>;
  expect(body).not.toHaveProperty("code");
  expect(
    input.responses.filter(
      (line) =>
        line.startsWith("POST /documents ") ||
        line.startsWith(`GET /documents/${input.documentId}/`),
    ),
  ).toEqual([`POST /documents 409 ${DOCUMENT_RESERVED}`]);
  expect(await storedDocumentOrganization(input.documentId)).toBeNull();
}

test("another user cannot create a purged organization's document id", async () => {
  const { mallory, root } = await registerMallory();
  await purgeAndRecover(
    (preemption) =>
      expectSquatRefused({
        ...preemption,
        containerId: root.kekState.containerId,
        mallory,
      }),
    expectOwnerRecovers,
  );
}, 180_000);

test("another user cannot create it in a folder the owner can read", async () => {
  const { mallory, organizationId, root } = await registerMallory();
  const squatInSharedFolder = async (preemption: Preemption) => {
    await addOrganizationMember({
      actor: mallory,
      member: preemption.owner,
      organizationId,
    });
    const sharedFolderId = await createPureApiChild(
      mallory,
      root.kekState.containerId,
    );
    await sharePureApiContainer({
      accessLevel: "read",
      containerId: sharedFolderId,
      recipient: preemption.owner,
      signer: mallory,
    });
    await expectSquatRefused({
      ...preemption,
      containerId: sharedFolderId,
      mallory,
    });
  };
  await purgeAndRecover(squatInSharedFolder, expectOwnerRecovers, [mallory]);
}, 180_000);

test("another user's device cannot recreate a purged organization's folder", async () => {
  const { mallory, root } = await registerMallory();
  const squatOnPurgedFolderId = async ({ folderId }: Preemption) => {
    const parent = await fetchContainerProjection(
      mallory,
      root.kekState.containerId,
    );
    const container = await buildCreateRequest({
      containerId: folderId,
      metadataDocumentId: folderId,
      parent: parent.bundle,
      parentContainerPath: parent.path,
      parentKekState: parent.kekState,
      signer: mallory,
    });
    const metadataDocument = await buildMetadataDocumentCreateRequest({
      containerId: folderId,
      containerRequest: container,
      parent: parent.bundle,
      parentContainerPath: parent.path,
      signer: mallory,
    });
    const response = await postJson({
      path: "/containers/with-metadata-document",
      request: { container, metadataDocument },
      token: mallory.token,
    });
    expect(response.status).toBe(409);
    expect(await response.text()).toBe(CONTAINER_RESERVED);
    expect(await storedContainerOrganization(folderId)).toBeNull();
  };
  await purgeAndRecover(squatOnPurgedFolderId, expectOwnerRecovers);
}, 180_000);

test("another user cannot bind a purged metadata document id to a fresh folder", async () => {
  const { mallory, root } = await registerMallory();
  await purgeAndRecover(async ({ folderId }) => {
    const response = await postChildContainerWithMetadataDocument({
      metadataDocumentId: folderId,
      owner: mallory,
      root,
    });
    expect({
      body: await response.text(),
      status: response.status,
    }).toEqual({ body: DOCUMENT_RESERVED, status: 409 });
  }, expectOwnerRecovers);
}, 180_000);

test("another user cannot create a purged folder id with a fresh metadata document", async () => {
  const { mallory, root } = await registerMallory();
  await purgeAndRecover(async ({ folderId }) => {
    const response = await postChildContainerWithMetadataDocument({
      containerId: folderId,
      owner: mallory,
      root,
    });
    expect({
      body: await response.text(),
      status: response.status,
    }).toEqual({ body: CONTAINER_RESERVED, status: 409 });
    expect(await storedContainerOrganization(folderId)).toBeNull();
  }, expectOwnerRecovers);
}, 180_000);

test("another user cannot provision an organization rooted at a purged folder id", async () => {
  const mallory = await registeredUser();
  const squatWithOrganizationRoot = async ({ folderId }: Preemption) => {
    const request = await createOrganizationRequestBody(mallory, {
      rootContainerId: folderId,
    });
    const response = await submitCreateOrganization(mallory, request);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Root container ID is unavailable",
    });
    expect(await storedContainerOrganization(folderId)).toBeNull();
  };
  await purgeAndRecover(squatWithOrganizationRoot, expectOwnerRecovers);
}, 180_000);
