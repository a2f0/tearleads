import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { purgedDocumentPeerOwners } from "@tearleads/api-shared/schema";
import { containerWrappingPublicKeyForTest } from "@tearleads/crypto/container-wrapping-test-fixtures";
import { createTestUser } from "@tearleads/test-utils";
import {
  DOCUMENT_SYNC_ERROR_CODES,
  isContainerMutationResponse,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { authenticate } from "../../../test/helpers/authenticate";
import {
  buildMetadataDocumentCreateRequest,
  signAndCheckContainerEvent,
} from "../../../test/helpers/containerCreateRequests";
import { createTestContainerKekId } from "../../../test/helpers/containerKekMaterial";
import {
  createContainerKeyEpoch,
  createContainerKeyWrap,
  parentKekRef,
} from "../../../test/helpers/containerKeying";
import { containerManifestRefs } from "../../../test/helpers/containerManifestRefs";
import { buildChildCreateRequest } from "../../../test/helpers/containerMutationArtifactKit";
import {
  createManifestBundle,
  loadPrincipalPoliciesForContainerPaths,
} from "../../../test/helpers/containerMutationRotations";
import {
  type CreatedDocumentFixture,
  withDocumentMutationArtifacts,
} from "../../../test/helpers/documentAcknowledgementFixture";
import {
  peerOwner,
  peerSpan,
} from "../../../test/helpers/documentPeerOwnership";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import {
  accessManifestFromContainerResponse,
  asVerifiedContainerManifest,
  bootstrapRoot,
  buildRootGrantRequest,
  kekStateFromContainerResponse,
  type StoredRootFixture,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { principalPolicyRefs } from "../../../test/helpers/principalPolicyRefs";
import {
  purgeOrganization,
  replacePurgedOrganization,
  reservationsOf,
} from "../../../test/helpers/purgedOrganizationRecovery";
import { registerUser } from "../../../test/helpers/registerUser";
import { postDocumentSync } from "../../../test/helpers/staleBundleHealKit";
import { withStoredContainerMutation } from "../../../test/helpers/storedContainerMutation";
import { routeApp } from "../../routeApp";
import { PURGED_DOCUMENT_ID_RESERVED } from "../../workflows/billing/purgedObjectReservations";
import { deleteContainer } from "../../workflows/containers/deleteContainer";

async function shareRoot(
  root: StoredRootFixture,
  owner: ReturnType<typeof createTestUser>,
  writer: ReturnType<typeof createTestUser>,
): Promise<StoredRootFixture> {
  const shared = await routeApp.request(
    `/containers/${root.kekState.containerId}/share`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(
        await buildRootGrantRequest({
          accessLevel: "write",
          previous: root.bundle,
          previousKekState: root.kekState,
          recipient: writer,
          signer: owner,
        }),
      ),
    },
  );
  expect(shared.status).toBe(200);
  const sharedBody = await shared.json();
  if (!isContainerMutationResponse(sharedBody)) {
    throw new Error("Expected a shared root");
  }
  const stored = await withStoredContainerMutation(sharedBody);
  return {
    bundle: await accessManifestFromContainerResponse(stored),
    kekState: await kekStateFromContainerResponse(stored),
    principalPolicies: root.principalPolicies,
  };
}

async function createFolderWithMetadata(input: {
  containerId: string;
  metadataDocumentId: string;
  owner: ReturnType<typeof createTestUser>;
  root: StoredRootFixture;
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
    },
    event,
  );
  const policies = await loadPrincipalPoliciesForContainerPaths([
    [input.root.bundle],
  ]);
  const containerReq = {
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
  const metadataDocumentReq = await buildMetadataDocumentCreateRequest({
    containerId: input.containerId,
    containerRequest: containerReq,
    parent: input.root.bundle,
    signer: input.owner,
  });
  const res = await routeApp.request("/containers/with-metadata-document", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${input.owner.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      container: containerReq,
      metadataDocument: metadataDocumentReq,
    }),
  });
  expect(res.status).toBe(200);
  const resBody = await res.json();
  return {
    containerId: input.containerId,
    createdMetadata: withDocumentMutationArtifacts(
      metadataDocumentReq,
      resBody.metadataDocument,
    ),
    folderManifestHash: bundle.manifestHash,
    metadataDocumentId: input.metadataDocumentId,
  };
}

async function syncMetadataPeerSpan(input: {
  created: CreatedDocumentFixture;
  folderId: string;
  folderManifestHash: string;
  peerId: string;
  start: number;
  end: number;
  root: StoredRootFixture;
  user: ReturnType<typeof createTestUser>;
}) {
  const { request } = await createSignedDocumentSyncRequest({
    authorizingContainerPathRefs: [
      [
        {
          containerId: input.root.kekState.containerId,
          manifestHash: input.root.bundle.manifestHash,
        },
        {
          containerId: input.folderId,
          manifestHash: input.folderManifestHash,
        },
      ],
    ],
    created: input.created,
    declaredSpan: peerSpan(input.peerId, input.start, input.end),
    owner: input.user,
    root: input.root,
  });
  return postDocumentSync(input.user, input.created.id, request);
}

test("recovering a purged folder with metadata document restores purged_document_peer_owners", async () => {
  const owner = createTestUser();
  const writer = createTestUser();
  for (const user of [owner, writer]) {
    await registerUser(user);
    await authenticate(user);
  }

  const initialRoot = await shareRoot(
    await bootstrapRoot(owner),
    owner,
    writer,
  );
  const originalOrgId = asVerifiedContainerManifest(initialRoot.bundle).state
    .organizationId;

  const folderId = crypto.randomUUID();
  const metadataDocId = folderId;
  const createdBefore = await createFolderWithMetadata({
    containerId: folderId,
    metadataDocumentId: metadataDocId,
    owner,
    root: initialRoot,
  });

  const bobPeer = "4242";
  const bobSync = await syncMetadataPeerSpan({
    created: createdBefore.createdMetadata,
    folderId,
    folderManifestHash: createdBefore.folderManifestHash,
    peerId: bobPeer,
    start: 0,
    end: 5,
    root: initialRoot,
    user: writer,
  });
  expect(bobSync.status).toBe(200);
  expect(await peerOwner(metadataDocId, bobPeer)).toBe(writer.userId);

  await purgeOrganization(originalOrgId);
  await replacePurgedOrganization(owner, originalOrgId);
  const replacementRoot = await shareRoot(
    await bootstrapRoot(owner),
    owner,
    writer,
  );
  const recreated = await createFolderWithMetadata({
    containerId: folderId,
    metadataDocumentId: metadataDocId,
    owner,
    root: replacementRoot,
  });

  expect(await reservationsOf([folderId, metadataDocId])).toEqual([]);
  const remainingPurgedPeers = await db
    .select()
    .from(purgedDocumentPeerOwners)
    .where(eq(purgedDocumentPeerOwners.documentId, metadataDocId));
  expect(remainingPurgedPeers).toEqual([]);
  expect(await peerOwner(metadataDocId, bobPeer)).toBe(writer.userId);

  // Owner may replay Bob's pre-purge span [0..5) as recovery owner, yet peer
  // ownership remains Bob's: owner cannot extend [5..6) and Bob stays able to write.
  const aliceReplay = await syncMetadataPeerSpan({
    created: recreated.createdMetadata,
    folderId,
    folderManifestHash: recreated.folderManifestHash,
    peerId: bobPeer,
    start: 0,
    end: 5,
    root: replacementRoot,
    user: owner,
  });
  expect(aliceReplay.status).toBe(200);
  expect(await peerOwner(metadataDocId, bobPeer)).toBe(writer.userId);

  const aliceHijack = await syncMetadataPeerSpan({
    created: recreated.createdMetadata,
    folderId,
    folderManifestHash: recreated.folderManifestHash,
    peerId: bobPeer,
    start: 5,
    end: 6,
    root: replacementRoot,
    user: owner,
  });
  expect(aliceHijack.status).toBe(409);
  expect(await aliceHijack.json()).toMatchObject({
    code: DOCUMENT_SYNC_ERROR_CODES.peerOwned,
  });

  const bobEditAfterRecovery = await syncMetadataPeerSpan({
    created: recreated.createdMetadata,
    folderId,
    folderManifestHash: recreated.folderManifestHash,
    peerId: bobPeer,
    start: 5,
    end: 6,
    root: replacementRoot,
    user: writer,
  });
  expect(bobEditAfterRecovery.status).toBe(200);

  const allowRestoreRes = await routeApp.request(
    `/documents/${metadataDocId}/peer-owners/allow-restore`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ allowMemberRestore: true }),
    },
  );
  expect(allowRestoreRes.status).toBe(200);
  expect(await allowRestoreRes.json()).toEqual({
    allowMemberRestore: true,
    documentId: metadataDocId,
    updatedPeerCount: 1,
  });
}, 60_000);

test("uncreated recovered metadata doc blocks non-owner lazy create and cleans up on container delete", async () => {
  const owner = createTestUser();
  const writer = createTestUser();
  for (const user of [owner, writer]) {
    await registerUser(user);
    await authenticate(user);
  }

  const initialRoot = await shareRoot(
    await bootstrapRoot(owner),
    owner,
    writer,
  );
  const originalOrgId = asVerifiedContainerManifest(initialRoot.bundle).state
    .organizationId;

  const folderId = crypto.randomUUID();
  const metadataDocId = crypto.randomUUID();
  const createdBefore = await createFolderWithMetadata({
    containerId: folderId,
    metadataDocumentId: metadataDocId,
    owner,
    root: initialRoot,
  });
  const bobSync = await syncMetadataPeerSpan({
    created: createdBefore.createdMetadata,
    folderId,
    folderManifestHash: createdBefore.folderManifestHash,
    peerId: "7373",
    start: 0,
    end: 3,
    root: initialRoot,
    user: writer,
  });
  expect(bobSync.status).toBe(200);

  await purgeOrganization(originalOrgId);
  await replacePurgedOrganization(owner, originalOrgId);
  const replacementRoot = await shareRoot(
    await bootstrapRoot(owner),
    owner,
    writer,
  );

  // Owner recreates only the container first; its metadata document reservation stays.
  const folderReq = await buildChildCreateRequest({
    containerId: folderId,
    metadataDocumentId: metadataDocId,
    root: replacementRoot,
    signer: owner,
  });
  const folderRes = await routeApp.request("/containers", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(folderReq),
  });
  expect(folderRes.status).toBe(200);
  expect(await reservationsOf([folderId, metadataDocId])).toEqual([
    `document:${metadataDocId} ${owner.userId} ${originalOrgId}`,
  ]);

  // A shared writer cannot lazily create the reserved metadata document ahead
  // of the recovery owner and bypass purged_document_peer_owners restoration.
  const writerMetaReq = await buildMetadataDocumentCreateRequest({
    containerId: folderId,
    containerRequest: folderReq,
    parent: replacementRoot.bundle,
    signer: writer,
  });
  const writerMetaRes = await routeApp.request("/documents", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${writer.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(writerMetaReq),
  });
  expect(writerMetaRes.status).toBe(409);
  expect(await writerMetaRes.json()).toMatchObject({
    error: PURGED_DOCUMENT_ID_RESERVED,
  });

  // Deleting the folder before its metadata document exists discards the
  // unconsumed document reservation while keeping snapshotted peer owners so a
  // second purge + recreation cycle still restores Bob's pre-purge peer.
  await deleteContainer(db, { containerId: folderId, userId: owner.userId });
  expect(await reservationsOf([folderId, metadataDocId])).toEqual([]);
  const retainedPeers = await db
    .select()
    .from(purgedDocumentPeerOwners)
    .where(eq(purgedDocumentPeerOwners.documentId, metadataDocId));
  expect(retainedPeers).toHaveLength(1);

  const replacementOrgId = asVerifiedContainerManifest(replacementRoot.bundle)
    .state.organizationId;
  await purgeOrganization(replacementOrgId);
  await replacePurgedOrganization(owner, replacementOrgId);
  const secondReplacementRoot = await shareRoot(
    await bootstrapRoot(owner),
    owner,
    writer,
  );
  const recreatedAfterSecondPurge = await createFolderWithMetadata({
    containerId: folderId,
    metadataDocumentId: metadataDocId,
    owner,
    root: secondReplacementRoot,
  });
  expect(await peerOwner(metadataDocId, "7373")).toBe(writer.userId);
  const ownerHijack = await syncMetadataPeerSpan({
    created: recreatedAfterSecondPurge.createdMetadata,
    folderId,
    folderManifestHash: recreatedAfterSecondPurge.folderManifestHash,
    peerId: "7373",
    start: 3,
    end: 4,
    root: secondReplacementRoot,
    user: owner,
  });
  expect(ownerHijack.status).toBe(409);
  expect(await ownerHijack.json()).toMatchObject({
    code: DOCUMENT_SYNC_ERROR_CODES.peerOwned,
  });
}, 60_000);
