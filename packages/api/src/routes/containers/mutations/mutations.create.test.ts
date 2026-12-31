import { test as bunTest, expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { containers, documents } from "@tearleads/api-shared/schema";
import { eq } from "drizzle-orm";
import {
  createTestContainerKekId,
  createTestContainerKekPredecessorBridge,
} from "../../../../test/helpers/containers/containerKekMaterial";
import {
  TEST_CONTACTS_SYSTEM_SLOT,
  test,
} from "../../../../test/helpers/containers/containerMutationRoutes";
import {
  arrangeOwnerRoot,
  buildCompositeCreatePayload,
  createCompositeContainer,
  loadContainerMetadataBinding,
  postCompositeCreate,
  postCompositeCreateRequest,
} from "../../../../test/helpers/containers/createFixtures";
import { currentDocumentLinkRows } from "../../../../test/helpers/documents/currentDocumentLinks";

test("POST /containers/with-metadata-document materializes the signed metadata document binding", async () => {
  const { owner, root } = await arrangeOwnerRoot();
  const { body, metadataDocumentId } = await createCompositeContainer({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });

  expect(
    await loadContainerMetadataBinding(body.container.containerId),
  ).toEqual({
    containerId: body.container.containerId,
    documentId: metadataDocumentId,
  });
});

test("POST /containers/with-metadata-document rejects a predecessor bridge on its initial KEK epoch", async () => {
  const { owner, root } = await arrangeOwnerRoot();
  const { containerId, payload } = await buildCompositeCreatePayload({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  const initialKeyEpochId = String(
    Reflect.get(payload.container.keyEpoch, "id"),
  );
  payload.container.predecessorBridge =
    (await createTestContainerKekPredecessorBridge({
      containerId,
      predecessorContainerKeyEpochId: initialKeyEpochId,
      successorContainerKeyEpochId: await createTestContainerKekId(
        containerId,
        2,
      ),
    })) as unknown as Record<string, unknown>;

  const response = await postCompositeCreateRequest(payload, owner.token);
  expect(response.status).toBe(409);
  await expect(response.json()).resolves.toEqual({
    error: "Initial container KEK epoch cannot have rotation artifacts",
  });
});

bunTest.each([null, TEST_CONTACTS_SYSTEM_SLOT])(
  "POST /containers/with-metadata-document atomically creates slot %s",
  async (systemSlot) => {
    const { owner, root } = await arrangeOwnerRoot();
    const { body, containerId, metadataDocumentId } =
      await createCompositeContainer({
        parent: root.bundle,
        parentKekState: root.kekState,
        signer: owner,
        systemSlot,
      });

    expect(body.container.containerId).toBe(containerId);
    expect(body.container.systemSlot).toBe(systemSlot ?? undefined);
    expect(body.metadataDocument.id).toBe(metadataDocumentId);

    expect(await loadContainerMetadataBinding(containerId)).toEqual({
      containerId,
      documentId: body.metadataDocument.id,
    });
    const [containerRow] = await db
      .select({
        systemSlot: containers.systemSlot,
        parentId: containers.parentId,
      })
      .from(containers)
      .where(eq(containers.id, containerId))
      .limit(1);
    expect(containerRow).toEqual({
      systemSlot,
      parentId: owner.rootContainerId,
    });

    const [documentLink] = await currentDocumentLinkRows(
      body.metadataDocument.id,
    );
    expect(documentLink).toEqual({
      containerId,
    });
  },
  10_000,
);

test("POST /containers/with-metadata-document rejects metadata document id reuse", async () => {
  const { owner, root } = await arrangeOwnerRoot();
  const { metadataDocumentId, payload } = await buildCompositeCreatePayload({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });
  await db.insert(documents).values({
    id: metadataDocumentId,
    createdByFingerprint: owner.fingerprint,
  });

  const response = await postCompositeCreateRequest(payload, owner.token);

  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: "Container metadata document already exists",
  });
});

test("POST /containers/with-metadata-document rejects child creates under stale parent manifests", async () => {
  const { owner, root } = await arrangeOwnerRoot();
  const { response } = await postCompositeCreate({
    parent: root.bundle,
    parentKekState: root.kekState,
    parentManifestHashOverride: "0".repeat(64),
    signer: owner,
  });

  expect(response.status).toBe(409);
});

test("POST /containers/with-metadata-document rejects signed events with missing dependency manifests", async () => {
  const { owner, root } = await arrangeOwnerRoot();
  const { response } = await postCompositeCreate({
    dependencyManifestHashesOverride: [],
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });

  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: "Access event dependency hashes do not match supplied manifests",
  });
});

test("POST /containers/with-metadata-document rejects malformed KEK request records", async () => {
  const { owner, root } = await arrangeOwnerRoot();
  const { payload } = await buildCompositeCreatePayload({
    parent: root.bundle,
    parentKekState: root.kekState,
    signer: owner,
  });

  payload.container.keyEpoch = {
    ...payload.container.keyEpoch,
    keyEpoch: "1",
  };

  const response = await postCompositeCreateRequest(payload, owner.token);

  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: "keyEpoch.keyEpoch is invalid",
  });
});
