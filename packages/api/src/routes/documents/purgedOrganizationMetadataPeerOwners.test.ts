import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { purgedDocumentPeerOwners } from "@tearleads/api-shared/schema";
import { createTestUser } from "@tearleads/test-utils";
import {
  DOCUMENT_SYNC_ERROR_CODES,
  isContainerMutationResponse,
  isDocumentCreateResponse,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { authenticate } from "../../../test/helpers/authenticate";
import { buildMetadataDocumentCreateRequest } from "../../../test/helpers/containerCreateRequests";
import { buildChildCreateRequest } from "../../../test/helpers/containerMutationArtifactKit";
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
import { createContainerOutcome } from "../../workflows/containers/mutations/createContainer";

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
  const containerReq = await buildChildCreateRequest({
    containerId: input.containerId,
    metadataDocumentId: input.metadataDocumentId,
    root: input.root,
    signer: input.owner,
  });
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
  const resBody: unknown = await res.json();
  if (
    typeof resBody !== "object" ||
    resBody === null ||
    !("metadataDocument" in resBody) ||
    !isDocumentCreateResponse(resBody.metadataDocument)
  ) {
    throw new Error("Expected a composite container+metadata response");
  }
  return {
    containerId: input.containerId,
    createdMetadata: withDocumentMutationArtifacts(
      metadataDocumentReq,
      resBody.metadataDocument,
    ),
    folderManifestHash: containerReq.expectedManifestHash,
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

async function createPurgedFolderWithWriterSpan(input: {
  bobPeer: string;
  end: number;
  metadataDocumentId?: string;
}) {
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
  const metadataDocId = input.metadataDocumentId ?? folderId;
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
    peerId: input.bobPeer,
    start: 0,
    end: input.end,
    root: initialRoot,
    user: writer,
  });
  expect(bobSync.status).toBe(200);
  expect(await peerOwner(metadataDocId, input.bobPeer)).toBe(writer.userId);
  await purgeOrganization(originalOrgId);
  await replacePurgedOrganization(owner, originalOrgId);
  const replacementRoot = await shareRoot(
    await bootstrapRoot(owner),
    owner,
    writer,
  );
  return {
    folderId,
    metadataDocId,
    originalOrgId,
    owner,
    replacementRoot,
    writer,
  };
}

test("recovering a purged folder with metadata document restores purged_document_peer_owners", async () => {
  const bobPeer = "4242";
  const { folderId, metadataDocId, owner, replacementRoot, writer } =
    await createPurgedFolderWithWriterSpan({ bobPeer, end: 5 });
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

test("uncreated recovered metadata doc blocks non-owner lazy create and retires cleanly across delete+re-purge", async () => {
  const {
    folderId,
    metadataDocId,
    originalOrgId,
    owner,
    replacementRoot,
    writer,
  } = await createPurgedFolderWithWriterSpan({
    bobPeer: "7373",
    end: 3,
    metadataDocumentId: crypto.randomUUID(),
  });

  // Simulate a pre-existing recovered container row whose metadata document was
  // not yet created so deleteContainer and lazy POST /documents keep covering
  // unconsumed document reservations and peer-owner snapshots.
  const folderReq = await buildChildCreateRequest({
    containerId: folderId,
    metadataDocumentId: metadataDocId,
    root: replacementRoot,
    signer: owner,
  });
  await db.transaction((executor) =>
    createContainerOutcome({
      executor,
      fingerprint: owner.fingerprint,
      request: folderReq,
      userId: owner.userId,
    }),
  );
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
  // unconsumed document reservation and dead peer-owner snapshot while keeping
  // the retired metadata binding so even a subsequent purge refuses reuse.
  await deleteContainer(db, { containerId: folderId, userId: owner.userId });
  expect(await reservationsOf([folderId, metadataDocId])).toEqual([]);
  const retainedPeers = await db
    .select()
    .from(purgedDocumentPeerOwners)
    .where(eq(purgedDocumentPeerOwners.documentId, metadataDocId));
  expect(retainedPeers).toHaveLength(0);

  const replacementOrgId = asVerifiedContainerManifest(replacementRoot.bundle)
    .state.organizationId;
  await purgeOrganization(replacementOrgId);
  await replacePurgedOrganization(owner, replacementOrgId);
  const secondReplacementRoot = await shareRoot(
    await bootstrapRoot(owner),
    owner,
    writer,
  );
  const recreateReq = await buildChildCreateRequest({
    containerId: folderId,
    metadataDocumentId: metadataDocId,
    root: secondReplacementRoot,
    signer: owner,
  });
  const recreateMetaReq = await buildMetadataDocumentCreateRequest({
    containerId: folderId,
    containerRequest: recreateReq,
    parent: secondReplacementRoot.bundle,
    signer: owner,
  });
  const recreateRes = await routeApp.request(
    "/containers/with-metadata-document",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        container: recreateReq,
        metadataDocument: recreateMetaReq,
      }),
    },
  );
  expect(recreateRes.status).toBe(409);
}, 60_000);

test("two-step recovery (container create then owner POST /documents) restores peer owners and blocks hijacking", async () => {
  const bobPeer = "8484";
  const { folderId, metadataDocId, owner, replacementRoot, writer } =
    await createPurgedFolderWithWriterSpan({
      bobPeer,
      end: 5,
      metadataDocumentId: crypto.randomUUID(),
    });

  const folderReq = await buildChildCreateRequest({
    containerId: folderId,
    metadataDocumentId: metadataDocId,
    root: replacementRoot,
    signer: owner,
  });
  await db.transaction((executor) =>
    createContainerOutcome({
      executor,
      fingerprint: owner.fingerprint,
      request: folderReq,
      userId: owner.userId,
    }),
  );

  const ownerMetaReq = await buildMetadataDocumentCreateRequest({
    containerId: folderId,
    containerRequest: folderReq,
    parent: replacementRoot.bundle,
    signer: owner,
  });
  const ownerMetaRes = await routeApp.request("/documents", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(ownerMetaReq),
  });
  expect(ownerMetaRes.status).toBe(200);
  const ownerMetaBody = await ownerMetaRes.json();
  if (!isDocumentCreateResponse(ownerMetaBody)) {
    throw new Error("Expected a metadata document create response");
  }
  const recreatedMeta = withDocumentMutationArtifacts(
    ownerMetaReq,
    ownerMetaBody,
  );

  expect(await reservationsOf([folderId, metadataDocId])).toEqual([]);
  expect(
    await db
      .select()
      .from(purgedDocumentPeerOwners)
      .where(eq(purgedDocumentPeerOwners.documentId, metadataDocId)),
  ).toEqual([]);
  expect(await peerOwner(metadataDocId, bobPeer)).toBe(writer.userId);

  const ownerHijack = await syncMetadataPeerSpan({
    created: recreatedMeta,
    folderId,
    folderManifestHash: folderReq.expectedManifestHash,
    peerId: bobPeer,
    start: 5,
    end: 6,
    root: replacementRoot,
    user: owner,
  });
  expect(ownerHijack.status).toBe(409);
  expect(await ownerHijack.json()).toMatchObject({
    code: DOCUMENT_SYNC_ERROR_CODES.peerOwned,
  });

  const bobEdit = await syncMetadataPeerSpan({
    created: recreatedMeta,
    folderId,
    folderManifestHash: folderReq.expectedManifestHash,
    peerId: bobPeer,
    start: 5,
    end: 6,
    root: replacementRoot,
    user: writer,
  });
  expect(bobEdit.status).toBe(200);
}, 60_000);
