import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { containers } from "@tearleads/api-shared/schema";
import type {
  ContainerMoveAccessEventBody,
  VerifiedContainerAccessManifest,
} from "@tearleads/crypto";
import {
  deriveOrganizationMetadataContainerSystemSlot,
  deriveOrganizationTrashSystemSlot,
} from "@tearleads/crypto";
import { containerWrappingPublicKeyForTest } from "@tearleads/crypto/container-wrapping-test-fixtures";
import { createTestUser } from "@tearleads/test-utils";
import {
  MAX_CONTAINER_KEY_EPOCH,
  MAX_DOCUMENT_CONTENT_KEY_EPOCH,
} from "@tearleads/validators/util";
import { and, eq } from "drizzle-orm";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  signAndCheckContainerEvent,
  withMetadataDocumentForCreate,
} from "../../../test/helpers/containers/containerCreateRequests";
import {
  buildContainerDeleteRequest,
  postContainerDelete,
} from "../../../test/helpers/containers/containerDelete";
import { createTestContainerKekId } from "../../../test/helpers/containers/containerKekMaterial";
import {
  createContainerKeyEpoch,
  createContainerKeyWrap,
  parentKekRef,
} from "../../../test/helpers/containers/containerKeying";
import {
  containerManifestRef,
  containerManifestRefs,
} from "../../../test/helpers/containers/containerManifestRefs";
import { buildChildCreateRequest } from "../../../test/helpers/containers/containerMutationArtifactKit";
import {
  createManifestBundle,
  createSignedContainerEvent,
  loadPrincipalPoliciesForContainerPaths,
} from "../../../test/helpers/containers/containerMutationRotations";
import {
  accessManifestFromResponse,
  createChild,
  expectMutationSuccess,
  kekStateFromResponse,
  postJson,
  postMutation,
  test,
} from "../../../test/helpers/containers/containerMutationRoutes";
import { buildGrantRequest } from "../../../test/helpers/containers/containerShareRequests";
import {
  asVerifiedContainerManifest,
  bootstrapRoot,
  createDocument,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { principalPolicyRefs } from "../../../test/helpers/principals/principalPolicyRefs";
import {
  registerAndAuthenticate,
  registerAndAuthenticateWithOrganization,
  registerUser,
} from "../../../test/helpers/registerUser";
import {
  decodeServedContainerProjection,
  queryContainerWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import { MAX_SAME_EPOCH_MANIFEST_HISTORY } from "../../access/read/containerKekStore";
import { routeApp } from "../../routeApp";
import { verifyContainerKekFromRequest } from "../../workflows/containers/mutations/shared/containerKek";

async function buildCustomMetadataContainerRequest(input: {
  containerId: string;
  metadataDocumentId: string;
  owner: ReturnType<typeof createTestUser>;
  root: Awaited<ReturnType<typeof bootstrapRoot>>;
}) {
  const parent = asVerifiedContainerManifest(input.root.bundle);
  const kekId = await createTestContainerKekId(input.containerId, 1);
  const body = {
    containerKeyPublicKey: containerWrappingPublicKeyForTest(kekId),
    systemSlot: null,
    eventType: "container.create" as const,
    parentContainerId: parent.state.containerId,
    parentManifestHash: input.root.bundle.manifestHash,
    metadataDocumentId: input.metadataDocumentId,
    containerKeyEpochId: kekId,
    directGrants: [],
    referencedPrincipalHeads: [],
    referencedUserDeviceHeads: [],
  };
  const event = await signAndCheckContainerEvent({
    body,
    dependencyManifestHashes: [input.root.bundle.manifestHash],
    objectId: input.containerId,
    organizationId: parent.state.organizationId,
    previousManifestHash: null,
    signer: input.owner,
  });
  const bundle = await createManifestBundle(
    {
      containerKeyPublicKey: body.containerKeyPublicKey,
      systemSlot: null,
      version: 1,
      containerId: input.containerId,
      organizationId: parent.state.organizationId,
      epoch: 1,
      previousManifestHash: null,
      eventHash: event.eventHash,
      parentContainerId: parent.state.containerId,
      parentManifestHash: input.root.bundle.manifestHash,
      metadataDocumentId: input.metadataDocumentId,
      containerKeyEpochId: kekId,
      directGrants: [],
      referencedPrincipalHeads: [],
      referencedUserDeviceHeads: [],
    },
    event,
  );
  const policies = await loadPrincipalPoliciesForContainerPaths([
    [input.root.bundle],
  ]);
  return {
    event: event.event as unknown as Record<string, unknown>,
    body: body as unknown,
    expectedManifestHash: bundle.manifestHash,
    parentContainerPathRefs: containerManifestRefs([input.root.bundle]),
    principalPolicyRefs: principalPolicyRefs(policies),
    keyEpoch: createContainerKeyEpoch({
      containerKeyEpochId: kekId,
      keyEpoch: 1,
      manifest: bundle,
      parentKekState: input.root.kekState,
    }) as unknown as Record<string, unknown>,
    keyring: null,
    predecessorBridge: null,
    wraps: [
      createContainerKeyWrap({
        containerKeyEpochId: kekId,
        recipientKind: "container",
        recipientId: input.root.kekState.containerId,
        recipientKeyEpochId: input.root.kekState.containerKeyEpochId,
        recipientKeyFingerprint: input.root.kekState.keyEpochHash,
        wrapManifestHash: bundle.manifestHash,
      }) as unknown as Record<string, unknown>,
    ],
    parentKekRef: parentKekRef(input.root.kekState),
    userRecipientKeys: [],
  };
}

test("POST /containers/with-metadata-document refuses Trash under the organization metadata root and keeps the slot free for the data root", async () => {
  const owner = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(owner);
  const dataRoot = await bootstrapRoot(owner);

  const metadataSlot = await deriveOrganizationMetadataContainerSystemSlot({
    organizationId,
  });
  const [metadataRow] = await db
    .select({ id: containers.id })
    .from(containers)
    .where(
      and(
        eq(containers.organizationId, organizationId),
        eq(containers.systemSlot, metadataSlot),
      ),
    )
    .limit(1);
  if (!metadataRow) throw new Error("Expected registered metadata root");

  const metaProjRes = await queryContainerWriterProjectionRequest(
    metadataRow.id,
    owner.token,
  );
  expect(metaProjRes.status).toBe(200);
  const metaProj = decodeServedContainerProjection(await metaProjRes.json());
  const metaBundle = metaProj.path[0];
  const metaKek = metaProj.containerKeks[0];
  if (!metaBundle || !metaKek) throw new Error("Expected metadata root bundle");

  const trashSlot = deriveOrganizationTrashSystemSlot(organizationId);
  const metaRootBundle = {
    event: metaBundle.event as unknown as Record<string, unknown>,
    manifest: metaBundle.manifest as unknown as Record<string, unknown>,
    manifestHash: metaBundle.manifestHash,
    state: metaBundle.state as unknown as Record<string, unknown>,
  };
  const badTrashReq = await buildChildCreateRequest({
    root: {
      bundle: metaRootBundle,
      kekState: metaKek as unknown as typeof dataRoot.kekState,
      principalPolicies: dataRoot.principalPolicies,
    },
    signer: owner,
    systemSlot: trashSlot,
  });
  const badRes = await postJson({
    path: "/containers/with-metadata-document",
    request: await withMetadataDocumentForCreate({
      container: badTrashReq,
      parent: metaRootBundle,
      signer: owner,
    }),
    token: owner.token,
  });
  expect(badRes.status).toBe(400);

  const goodTrashReq = await buildChildCreateRequest({
    root: dataRoot,
    signer: owner,
    systemSlot: trashSlot,
  });
  const goodRes = await postJson({
    path: "/containers/with-metadata-document",
    request: await withMetadataDocumentForCreate({
      container: goodTrashReq,
      parent: dataRoot.bundle,
      signer: owner,
    }),
    token: owner.token,
  });
  expect(goodRes.status).toBe(200);
});

test("POST /containers/:id/move refuses an unrotated move reusing the prior KEK epoch", async () => {
  const owner = createTestUser();
  await registerAndAuthenticate(owner);
  const recipient = createTestUser();
  await registerAndAuthenticate(recipient);

  const root = await bootstrapRoot(owner);
  const parent = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  const parentBundle = accessManifestFromResponse(parent);
  const parentKekState = kekStateFromResponse(parent);
  const child = await createChild({
    parent: parentBundle,
    parentContainerPath: [root.bundle, parentBundle],
    parentKekState,
    signer: owner,
  });
  const childBundle = accessManifestFromResponse(child);
  const childKekState = kekStateFromResponse(child);
  const childState = asVerifiedContainerManifest(childBundle).state;

  const parentShare = await expectMutationSuccess(
    await postMutation({
      path: `/containers/${parent.containerId}/share`,
      request: await buildGrantRequest({
        parentKekState: root.kekState,
        previous: parentBundle,
        previousContainerPath: [root.bundle, parentBundle],
        previousKekState: parentKekState,
        recipient,
        signer: owner,
      }),
      token: owner.token,
    }),
  );
  const updatedParentBundle = accessManifestFromResponse(parentShare);
  const updatedParentKekState = kekStateFromResponse(parentShare);

  const body: ContainerMoveAccessEventBody = {
    eventType: "container.move",
    parentContainerId: parent.containerId,
    parentManifestHash: updatedParentBundle.manifestHash,
    containerKeyEpochId: childState.containerKeyEpochId ?? "",
    containerKeyPublicKey: childState.containerKeyPublicKey ?? "",
    keyringHash: "0".repeat(64),
    predecessorBridgeHash: "f".repeat(64),
    referencedUserDeviceHeads: childState.referencedUserDeviceHeads,
  };
  const previousPath = [root.bundle, updatedParentBundle, childBundle];
  const destinationPath = [root.bundle, updatedParentBundle];
  const event = await createSignedContainerEvent({
    body,
    dependencyManifestHashes: [
      ...new Set(
        [...previousPath, ...destinationPath].map((b) => b.manifestHash),
      ),
    ].sort(),
    objectId: child.containerId,
    organizationId: childState.organizationId,
    previousManifestHash: childBundle.manifestHash,
    signer: owner,
  });
  const nextBundle = await createManifestBundle(
    {
      ...childState,
      epoch: childState.epoch + 1,
      previousManifestHash: childBundle.manifestHash,
      eventHash: event.eventHash,
      parentContainerId: parent.containerId,
      parentManifestHash: updatedParentBundle.manifestHash,
    },
    event,
  );
  const principalPolicies = await loadPrincipalPoliciesForContainerPaths([
    previousPath,
    destinationPath,
  ]);

  const response = await postMutation({
    path: `/containers/${child.containerId}/move`,
    request: {
      event: event.event as unknown as Record<string, unknown>,
      body: body as unknown,
      expectedManifestHash: nextBundle.manifestHash,
      previousManifestRef: containerManifestRef(childBundle),
      previousContainerPathRefs: containerManifestRefs(previousPath),
      destinationParentContainerPathRefs:
        containerManifestRefs(destinationPath),
      containerManifestHistoryRefs: [containerManifestRef(childBundle)],
      principalPolicyRefs: principalPolicyRefs(principalPolicies),
      keyEpoch: childKekState.keyEpoch as unknown as Record<string, unknown>,
      keyring: null,
      predecessorBridge: null,
      wraps: childKekState.wraps as unknown as Record<string, unknown>[],
      parentKekRef: parentKekRef(updatedParentKekState),
      userRecipientKeys: [],
    },
    token: owner.token,
  });
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    error: expect.stringContaining("container.move must rotate"),
  });
});

test("canonical lowercase UUIDs and key-epoch bounds return HTTP 400 across container and document routes", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const doc = await createDocument({ owner, root });

  const upperMetaReq = await buildCustomMetadataContainerRequest({
    containerId: crypto.randomUUID(),
    metadataDocumentId: crypto.randomUUID().toUpperCase(),
    owner,
    root,
  });
  const upperMetaRes = await routeApp.request(
    "/containers/with-metadata-document",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        await withMetadataDocumentForCreate({
          container: upperMetaReq,
          parent: root.bundle,
          signer: owner,
        }),
      ),
    },
  );
  expect(upperMetaRes.status).toBe(400);

  const nonUuidMetaReq = await buildCustomMetadataContainerRequest({
    containerId: crypto.randomUUID(),
    metadataDocumentId: "not-a-uuid",
    owner,
    root,
  });
  const nonUuidMetaRes = await routeApp.request(
    "/containers/with-metadata-document",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        await withMetadataDocumentForCreate({
          container: nonUuidMetaReq,
          parent: root.bundle,
          signer: owner,
        }),
      ),
    },
  );
  expect(nonUuidMetaRes.status).toBe(400);

  const badSyncRes = await routeApp.request("/documents/not-a-uuid/sync", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ afterSequence: 0, outgoingUpdates: [] }),
  });
  expect(badSyncRes.status).toBe(400);

  const badDeleteRes = await postContainerDelete(
    "not-a-uuid",
    owner,
    await buildContainerDeleteRequest({ path: [root.bundle], signer: owner }),
  );
  expect(badDeleteRes.status).toBe(400);
  expect(await badDeleteRes.json()).toEqual({ error: "Invalid containerId" });

  const authHeaders = { Authorization: `Bearer ${owner.token}` };
  for (const [base, max] of [
    [`/documents/${doc.id}/dek-log`, MAX_DOCUMENT_CONTENT_KEY_EPOCH],
    [
      `/containers/${root.kekState.containerId}/kek-log`,
      MAX_CONTAINER_KEY_EPOCH,
    ],
  ] as const) {
    const ok = await routeApp.request(`${base}?afterKeyEpoch=${max}`, {
      headers: authHeaders,
    });
    expect(ok.status).toBe(200);
    const over = await routeApp.request(`${base}?afterKeyEpoch=${max + 1}`, {
      headers: authHeaders,
    });
    expect(over.status).toBe(400);
  }
});

test("verifyContainerKekFromRequest refuses unrotated container grants once same-epoch manifest depth reaches MAX_SAME_EPOCH_MANIFEST_HISTORY", async () => {
  const owner = createTestUser();
  await registerAndAuthenticate(owner);
  const recipient = createTestUser();
  await registerAndAuthenticate(recipient);
  const root = await bootstrapRoot(owner);
  const child = await createChild({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  const childBundle = accessManifestFromResponse(child);
  const childKekState = kekStateFromResponse(child);
  const childVerified = asVerifiedContainerManifest(childBundle);

  const grantRequest = await buildGrantRequest({
    parentKekState: root.kekState,
    previous: childBundle,
    previousContainerPath: [root.bundle, childBundle],
    previousKekState: childKekState,
    recipient,
    signer: owner,
  });
  const grantBody = grantRequest.body as {
    readonly referencedUserDeviceHead: VerifiedContainerAccessManifest["state"]["referencedUserDeviceHeads"][number];
  };
  const grantManifest: VerifiedContainerAccessManifest = {
    ...childVerified,
    event: {
      ...childVerified.event,
      body: grantRequest.body as never,
      event: grantRequest.event as never,
    },
    manifestHash: grantRequest.expectedManifestHash,
    state: {
      ...childVerified.state,
      directGrants: [
        ...childVerified.state.directGrants,
        {
          accessLevel: "read",
          subjectId: recipient.userId,
          subjectType: "user",
        },
      ],
      referencedUserDeviceHeads: [
        ...childVerified.state.referencedUserDeviceHeads,
        grantBody.referencedUserDeviceHead,
      ],
      epoch: childVerified.state.epoch + MAX_SAME_EPOCH_MANIFEST_HISTORY,
      previousManifestHash: childVerified.manifestHash,
    },
  };

  const principalPolicies = await loadPrincipalPoliciesForContainerPaths([
    [root.bundle, childBundle],
  ]);

  await expect(
    db.transaction((tx) =>
      verifyContainerKekFromRequest(tx, grantRequest as never, grantManifest, {
        containerManifestHistory: [childVerified],
        parentManifestHistory: [asVerifiedContainerManifest(root.bundle)],
        previousManifest: childVerified,
        principalPolicies,
      }),
    ),
  ).rejects.toMatchObject({
    message:
      "Container same-epoch manifest history limit reached; rekey required",
    status: 409,
  });
});
