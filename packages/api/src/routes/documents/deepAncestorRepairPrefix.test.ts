import { expect, test } from "bun:test";
import { computeDocumentContentKeyTargetHash } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import {
  isContainerWriterProjectionResponse,
  isDocumentSyncResponse,
} from "@tearleads/validators/response";
import { MAX_INLINE_CONTAINER_REKEYS } from "@tearleads/validators/util";
import { authenticate } from "../../../test/helpers/authenticate";
import { postJson } from "../../../test/helpers/containerMutationRoutes";
import { contentKeyEnvelopeFixture } from "../../../test/helpers/contentKeyEnvelope";
import { createSignedDocumentSyncRequest } from "../../../test/helpers/documentUpdateRequests";
import { bootstrapRoot } from "../../../test/helpers/keyingWriterProjectionKit";
import { addOrganizationMember } from "../../../test/helpers/organizationMembership";
import {
  buildBareRekeyMutation,
  createPureApiChild,
  fetchContainerProjection,
  rekeyPureApiContainer,
  sharePureApiContainer,
} from "../../../test/helpers/pureApiContainerOps";
import {
  createPureApiDocument,
  fetchDocumentProjection,
  syncPureApiDocument,
} from "../../../test/helpers/pureApiDocumentOps";
import { registerUser } from "../../../test/helpers/registerUser";
import {
  decodeServedContainerProjectionItem,
  queryContainerWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import { buildSignedDocumentContentKeyBundleArtifacts } from "../../../test/helpers/signedDocumentContentKeyBundleFixture";

const DEEP_DESCENDANT_COUNT = MAX_INLINE_CONTAINER_REKEYS + 2;

test.each([
  { mode: "prefix-16", standaloneCount: MAX_INLINE_CONTAINER_REKEYS },
  { mode: "interrupted-17", standaloneCount: MAX_INLINE_CONTAINER_REKEYS + 1 },
] as const)(
  "18-descendant chain enforces the 16-rekey inline cap and commits after $mode standalone prefix repair",
  async ({ standaloneCount }) => {
    const owner = createTestUser();
    await registerUser(owner);
    await authenticate(owner);
    const root = await bootstrapRoot(owner);
    const rootId = root.kekState.containerId;

    const descendantIds: string[] = [];
    let parentId = rootId;
    for (let index = 0; index < DEEP_DESCENDANT_COUNT; index += 1) {
      const childId = await createPureApiChild(owner, parentId);
      descendantIds.push(childId);
      parentId = childId;
    }
    const leafId = parentId;
    const created = await createPureApiDocument({
      containerId: leafId,
      owner,
    });
    const baselineWrite = await syncPureApiDocument({
      documentId: created.documentId,
      writer: owner,
    });
    expect(baselineWrite.status).toBe(200);

    // Rotate the root, leaving all 18 descendants stale.
    const rotated = await rekeyPureApiContainer(owner, rootId);
    expect(rotated).not.toBeNull();

    // A write without repairs is refused with 409 (stale parent edge), and
    // carrying all 18 descendant rekeys inline exceeds
    // MAX_INLINE_CONTAINER_REKEYS (16) and is refused with 400.
    const unrepaired = await syncPureApiDocument({
      documentId: created.documentId,
      writer: owner,
    });
    expect(unrepaired.status).toBe(409);

    const overLimit = await syncPureApiDocument({
      documentId: created.documentId,
      repairStaleContainers: true,
      writer: owner,
    });
    expect(overLimit.status).toBe(400);

    // Repair the standalone prefix top-down, then carry the remaining tail
    // inline on the document write transaction.
    for (const containerId of descendantIds.slice(0, standaloneCount)) {
      const repaired = await rekeyPureApiContainer(owner, containerId);
      expect(repaired).not.toBeNull();
    }

    const tailWrite = await syncPureApiDocument({
      documentId: created.documentId,
      repairStaleContainers: true,
      writer: owner,
    });
    expect(tailWrite.status).toBe(200);
    expect(isDocumentSyncResponse(tailWrite.body)).toBe(true);
    if (!isDocumentSyncResponse(tailWrite.body)) {
      throw new Error("Expected document sync response after prefix repair");
    }
    expect(tailWrite.body.acceptedOutgoingUpdateIds).toContain(
      tailWrite.updateId,
    );

    const projection = await fetchDocumentProjection(owner, created.documentId);
    const leafTarget = projection.contentKeyBundle.targets.find(
      (target) => target.containerId === leafId,
    );
    expect(leafTarget?.containerKeyEpoch).toBeGreaterThan(1);
    expect(projection.contentKeyBundle.targetHash).toBe(
      await computeDocumentContentKeyTargetHash(
        projection.contentKeyBundle.targets.map((entry) => ({
          containerId: entry.containerId,
          containerKeyEpoch: entry.containerKeyEpoch,
          containerKeyEpochId: entry.containerKeyEpochId,
          containerManifestHash: entry.containerManifestHash,
        })),
      ),
    );
    const readBack = await postJson({
      path: `/documents/${created.documentId}/sync`,
      request: {
        contentKeyEpoch: projection.contentKeyBundle.contentKeyEpoch,
        expectedLinkSetManifestHash: projection.documentManifest.manifestHash,
        expectedTargetHash: projection.contentKeyBundle.targetHash,
        localVersionVector: null,
        outgoingUpdates: [],
        supportsPullPagination: true,
      },
      token: owner.token,
    });
    expect(readBack.status).toBe(200);
    const readBody = await readBack.json();
    expect(isDocumentSyncResponse(readBody)).toBe(true);
    if (!isDocumentSyncResponse(readBody)) {
      throw new Error("Expected sync read-back response");
    }
    expect(readBody.updates.map((update) => update.id)).toContain(
      tailWrite.updateId,
    );
  },
  60_000,
);

test("child-only writer cannot read an unreadable root projection yet repairs its own stale child inline", async () => {
  const owner = createTestUser();
  const writer = createTestUser();
  for (const user of [owner, writer]) {
    await registerUser(user);
    await authenticate(user);
  }
  const root = await bootstrapRoot(owner);
  const rootId = root.kekState.containerId;
  const organizationId = String(
    Reflect.get(root.bundle.state, "organizationId"),
  );
  await addOrganizationMember({ actor: owner, member: writer, organizationId });

  const leafId = await createPureApiChild(owner, rootId);
  const created = await createPureApiDocument({
    containerId: leafId,
    owner,
  });
  await sharePureApiContainer({
    accessLevel: "write",
    containerId: leafId,
    recipient: writer,
    signer: owner,
  });

  const rootRead = await queryContainerWriterProjectionRequest(
    rootId,
    writer.token,
  );
  expect(rootRead.status).toBe(200);
  const rootItem = decodeServedContainerProjectionItem(await rootRead.json());
  if (!("failure" in rootItem)) {
    throw new Error("Expected refusal when reading unreadable ancestor root");
  }
  expect([403, 404]).toContain(rootItem.failure.status);

  // Rotate root as owner; child-only writer repairs leaf inline on its write.
  const rotated = await rekeyPureApiContainer(owner, rootId);
  expect(rotated).not.toBeNull();

  const writerSync = await syncPureApiDocument({
    documentId: created.documentId,
    repairStaleContainers: true,
    writer,
  });
  expect(writerSync.status).toBe(200);
  expect(isDocumentSyncResponse(writerSync.body)).toBe(true);
  if (!isDocumentSyncResponse(writerSync.body)) {
    throw new Error("Expected child-only writer sync response");
  }
  expect(writerSync.body.acceptedOutgoingUpdateIds).toContain(
    writerSync.updateId,
  );
  const afterWriterProj = await fetchDocumentProjection(
    writer,
    created.documentId,
  );
  expect(afterWriterProj.contentKeyBundleStale).toBeUndefined();
  expect(
    afterWriterProj.contentKeyBundle.targets.find(
      (target) => target.containerId === leafId,
    )?.containerKeyEpoch,
  ).toBeGreaterThan(1);
}, 30_000);

test("shallow 2-level inline repair commits post-rekey targets and updates document projection target hash", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const rootId = root.kekState.containerId;
  const parentId = await createPureApiChild(owner, rootId);
  const leafId = await createPureApiChild(owner, parentId);
  const created = await createPureApiDocument({
    containerId: leafId,
    owner,
  });
  const beforeProj = await fetchDocumentProjection(owner, created.documentId);
  const beforeLeaf = beforeProj.authorizingContainerPaths[0]?.path.at(-1);

  expect(await rekeyPureApiContainer(owner, rootId)).not.toBeNull();

  const repairedSync = await syncPureApiDocument({
    documentId: created.documentId,
    repairStaleContainers: true,
    writer: owner,
  });
  expect(repairedSync.status).toBe(200);
  expect(isDocumentSyncResponse(repairedSync.body)).toBe(true);
  if (!isDocumentSyncResponse(repairedSync.body)) {
    throw new Error("Expected document sync response");
  }
  expect(repairedSync.body.acceptedOutgoingUpdateIds).toContain(
    repairedSync.updateId,
  );

  const afterProj = await fetchDocumentProjection(owner, created.documentId);
  const afterLeaf = afterProj.authorizingContainerPaths[0]?.path.at(-1);
  expect(afterProj.contentKeyBundleStale).toBeUndefined();
  expect(afterLeaf?.manifestHash).not.toBe(beforeLeaf?.manifestHash);
  expect(afterProj.contentKeyBundle.targetHash).not.toBe(
    beforeProj.contentKeyBundle.targetHash,
  );
  expect(afterProj.contentKeyBundle.targetHash).toBe(
    await computeDocumentContentKeyTargetHash(
      afterProj.contentKeyBundle.targets.map((entry) => ({
        containerId: entry.containerId,
        containerKeyEpoch: entry.containerKeyEpoch,
        containerKeyEpochId: entry.containerKeyEpochId,
        containerManifestHash: entry.containerManifestHash,
      })),
    ),
  );
  const targetForLeaf = afterProj.contentKeyBundle.targets.find(
    (entry) => entry.containerId === leafId,
  );
  expect(targetForLeaf?.containerManifestHash).toBe(afterLeaf?.manifestHash);
  expect(targetForLeaf?.containerKeyEpoch).toBeGreaterThan(1);
}, 30_000);

test("document sync commits an inline root rekey against post-rekey targets", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const rootId = root.kekState.containerId;
  const organizationId = String(
    Reflect.get(root.bundle.state, "organizationId"),
  );
  const created = await createPureApiDocument({
    containerId: rootId,
    owner,
  });
  const rotatedRoot = await buildBareRekeyMutation(owner, rootId);
  const nextTargets = [
    {
      containerId: rootId,
      containerKeyEpoch: rotatedRoot.kekState.containerKeyEpoch,
      containerKeyEpochId: rotatedRoot.kekState.containerKeyEpochId,
      containerManifestHash: rotatedRoot.bundle.manifestHash,
      ...contentKeyEnvelopeFixture(
        "Document",
        `inline-root-rekey:${created.documentId}`,
      ),
    },
  ];
  const nextTargetHash = await computeDocumentContentKeyTargetHash(
    nextTargets.map((entry) => ({
      containerId: entry.containerId,
      containerKeyEpoch: entry.containerKeyEpoch,
      containerKeyEpochId: entry.containerKeyEpochId,
      containerManifestHash: entry.containerManifestHash,
    })),
  );
  const signedBundle = await buildSignedDocumentContentKeyBundleArtifacts({
    authorizingManifestHashes: [rotatedRoot.bundle.manifestHash],
    contentKeyEpoch: created.contentKeyEpoch + 1,
    documentId: created.documentId,
    linkSetManifestHash: created.manifestHash,
    openingContainerManifestHashes: [rotatedRoot.bundle.manifestHash],
    organizationId,
    signer: owner,
  });
  const contentKeyBundle = {
    ...signedBundle,
    contentKeyEpoch: created.contentKeyEpoch + 1,
    documentId: created.documentId,
    linkSetManifestHash: created.manifestHash,
    targetHash: nextTargetHash,
    targets: nextTargets,
  };
  const { request, updateId } = await createSignedDocumentSyncRequest({
    authorizingContainerPathRefs: [
      [{ containerId: rootId, manifestHash: rotatedRoot.bundle.manifestHash }],
    ],
    contentKeyBundle,
    created,
    includeContentKeyBundle: true,
    owner,
    root: { bundle: rotatedRoot.bundle, kekState: rotatedRoot.kekState },
  });
  const syncRes = await postJson({
    path: `/documents/${created.documentId}/sync`,
    request: {
      ...request,
      containerRekeys: [rotatedRoot.request],
      inlineRekeyCommitId: new Bun.CryptoHasher("sha256")
        .update(
          `inline-root:${created.documentId}:${rotatedRoot.bundle.manifestHash}`,
        )
        .digest("hex"),
    },
    token: owner.token,
  });
  expect(syncRes.status, await syncRes.clone().text()).toBe(200);
  const syncBody = await syncRes.json();
  expect(isDocumentSyncResponse(syncBody)).toBe(true);
  if (!isDocumentSyncResponse(syncBody)) {
    throw new Error("Expected inline root rekey sync response");
  }
  expect(syncBody.acceptedOutgoingUpdateIds).toContain(updateId);

  const rootProjection = await fetchContainerProjection(owner, rootId);
  expect(isContainerWriterProjectionResponse(rootProjection.projection)).toBe(
    true,
  );
  expect(rootProjection.bundle.manifestHash).toBe(
    rotatedRoot.bundle.manifestHash,
  );
  const docProjection = await fetchDocumentProjection(
    owner,
    created.documentId,
  );
  expect(
    docProjection.documentKekTargets.linkedContainerManifestHashes,
  ).toEqual([rotatedRoot.bundle.manifestHash]);
  expect(docProjection.contentKeyBundle.targetHash).toBe(nextTargetHash);
  expect(docProjection.contentKeyBundleStale).toBeUndefined();
}, 20_000);
