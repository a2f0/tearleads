import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  accessEvents,
  accessManifestDocumentLinkProjection,
  accessManifestHeads,
  accessManifests,
  containerMetadataDocuments,
  documentContentKeyEpochs,
  documentContentKeyTargets,
  documentManifestObservations,
  documents,
} from "@tearleads/api-shared/schema";
import { computeContainerKekLevelDigest } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import {
  type ContainerKekWireLevel,
  decodeContainerWriterProjectionBatch,
  decodeDocumentWriterProjectionBatch,
  isContainerKekWireLevel,
  isDocumentCreateResponse,
  isQueryContainerWriterProjectionsWireResponse,
  isQueryDocumentWriterProjectionsWireResponse,
} from "@tearleads/validators/response";
import { and, eq, inArray } from "drizzle-orm";
import invariant from "invariant";
import { authenticate } from "../../../test/helpers/authenticate";
import { createChildContainer } from "../../../test/helpers/keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  asVerifiedContainerManifest,
  bootstrapRoot,
  createDocument,
  createDocumentRequest,
} from "../../../test/helpers/keyingWriterProjectionKit";
import { registerUser } from "../../../test/helpers/registerUser";
import { routeApp } from "../../routeApp";

// Simulates a pre-existing container row whose metadata document was not yet
// created, so queryWriterProjections keeps covering coded 404 metadata failures
// and cross-container metadata linkage checks after removing plain POST /containers.
async function deleteMetadataDocumentRows(documentId: string): Promise<void> {
  const epochs = await db
    .select({ id: documentContentKeyEpochs.id })
    .from(documentContentKeyEpochs)
    .where(eq(documentContentKeyEpochs.documentId, documentId));
  if (epochs.length > 0) {
    await db.delete(documentContentKeyTargets).where(
      inArray(
        documentContentKeyTargets.documentContentKeyEpochId,
        epochs.map((epoch) => epoch.id),
      ),
    );
  }
  await db
    .delete(documentContentKeyEpochs)
    .where(eq(documentContentKeyEpochs.documentId, documentId));
  await db
    .delete(accessManifestDocumentLinkProjection)
    .where(eq(accessManifestDocumentLinkProjection.documentId, documentId));
  await db
    .delete(accessManifestHeads)
    .where(eq(accessManifestHeads.objectId, documentId));
  await db
    .delete(accessManifests)
    .where(eq(accessManifests.objectId, documentId));
  await db.delete(accessEvents).where(eq(accessEvents.objectId, documentId));
  await db.delete(documents).where(eq(documents.id, documentId));
}

test("POST /containers/writer-projections/query serves shared bundles, org policy evidence, metadata document, and per-item failures", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const rootMetadataDocumentId = asVerifiedContainerManifest(root.bundle).state
    .metadataDocumentId;
  const child = await createChildContainer({ parent: root, signer: owner });
  const childMetadataDocumentId = asVerifiedContainerManifest(
    await accessManifestFromContainerResponse(child),
  ).state.metadataDocumentId;
  await deleteMetadataDocumentRows(childMetadataDocumentId);

  const stranger = createTestUser();
  await registerUser(stranger);
  await authenticate(stranger);
  const strangerRoot = await bootstrapRoot(stranger);

  const missingContainerId = crypto.randomUUID();
  const containerIds = [
    root.kekState.containerId,
    child.containerId,
    strangerRoot.kekState.containerId,
    missingContainerId,
  ];
  const response = await routeApp.request(
    "/containers/writer-projections/query",
    {
      body: JSON.stringify({
        containerIds,
        includeMetadataDocument: true,
      }),
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    },
  );

  expect(response.status).toBe(200);
  const wire = await response.json();
  expect(isQueryContainerWriterProjectionsWireResponse(wire)).toBe(true);
  if (!isQueryContainerWriterProjectionsWireResponse(wire)) {
    throw new Error("Expected valid batch container projection response");
  }
  expect(Object.keys(wire.policyEvidenceByOrganization)).toEqual([
    asVerifiedContainerManifest(root.bundle).state.organizationId,
  ]);

  const decoded = decodeContainerWriterProjectionBatch(wire);
  invariant(decoded, "expected batch container projection to decode");
  expect(decoded).toHaveLength(4);

  const [rootItem, childItem, forbiddenItem, missingItem] = decoded;
  invariant(rootItem && "projection" in rootItem, "expected root projection");
  expect(rootItem.projection.containerId).toBe(root.kekState.containerId);
  expect(rootItem.metadataDocument?.documentId).toBe(rootMetadataDocumentId);
  expect(rootItem.metadataDocument?.authorizingContainerPaths).toHaveLength(1);

  const [observed] = await db
    .select()
    .from(documentManifestObservations)
    .where(
      and(
        eq(documentManifestObservations.documentId, rootMetadataDocumentId),
        eq(documentManifestObservations.userId, owner.userId),
      ),
    );
  expect(observed?.manifestHash).toBe(
    rootItem.metadataDocument?.documentManifest.manifestHash,
  );

  // child's metadata document has not been created yet -> coded 404 on metadataDocumentFailure
  invariant(
    childItem && "projection" in childItem,
    "expected child projection",
  );
  expect(childItem.metadataDocument).toBeUndefined();
  expect(childItem.metadataDocumentFailure).toMatchObject({
    code: "document_not_found",
    status: 404,
  });

  invariant(
    forbiddenItem && "failure" in forbiddenItem,
    "expected forbidden failure",
  );
  expect(forbiddenItem.failure.status).toBe(403);

  invariant(
    missingItem && "failure" in missingItem,
    "expected missing failure",
  );
  expect(missingItem.failure).toEqual({
    code: "container_not_found",
    error: "Container not found",
    status: 404,
  });
});

test("POST /containers/writer-projections/query omits knownCitations manifests, kekLevels, and directories", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const child = await createChildContainer({ parent: root, signer: owner });
  const containerIds = [root.kekState.containerId, child.containerId];

  const warmRes = await routeApp.request(
    "/containers/writer-projections/query",
    {
      body: JSON.stringify({ containerIds }),
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    },
  );
  const warmWire = await warmRes.json();
  invariant(
    isQueryContainerWriterProjectionsWireResponse(warmWire),
    "expected warm batch response",
  );
  const warmDecoded = decodeContainerWriterProjectionBatch(warmWire);
  invariant(warmDecoded, "expected warm batch to decode");

  const heldBundles = new Map(Object.entries(warmWire.bundles));
  const heldLevels = new Map<string, ContainerKekWireLevel>();
  for (const item of warmWire.results) {
    if ("projection" in item) {
      for (const kek of item.projection.containerKeks) {
        if (!isContainerKekWireLevel(kek)) continue;
        const digest = await computeContainerKekLevelDigest(kek);
        invariant(digest, "expected a KEK level digest");
        heldLevels.set(digest, kek);
      }
    }
  }
  const heldDirectories = new Map<
    string,
    NonNullable<
      (typeof warmWire.policyEvidenceByOrganization)[string]["organizationPayloads"][number]["payload"]
    >
  >();
  for (const ev of Object.values(warmWire.policyEvidenceByOrganization)) {
    for (const entry of ev.organizationPayloads) {
      if (entry.payload !== null) {
        heldDirectories.set(entry.reference.stateHash, entry.payload);
      }
    }
  }
  expect(heldBundles.size).toBeGreaterThan(0);
  expect(heldLevels.size).toBeGreaterThan(0);
  expect(heldDirectories.size).toBeGreaterThan(0);

  const citedRes = await routeApp.request(
    "/containers/writer-projections/query",
    {
      body: JSON.stringify({
        containerIds,
        knownCitations: {
          directories: [...heldDirectories.keys()],
          kekLevels: [...heldLevels.keys()],
          manifests: [...heldBundles.keys()],
        },
      }),
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    },
  );
  expect(citedRes.status).toBe(200);
  const citedWire = await citedRes.json();
  invariant(
    isQueryContainerWriterProjectionsWireResponse(citedWire),
    "expected cited batch response",
  );
  expect(Object.keys(citedWire.bundles)).toHaveLength(0);
  for (const item of citedWire.results) {
    if ("projection" in item) {
      for (const kek of item.projection.containerKeks) {
        expect("levelDigest" in kek).toBe(true);
      }
    }
  }
  for (const ev of Object.values(citedWire.policyEvidenceByOrganization)) {
    for (const entry of ev.organizationPayloads) {
      expect(entry.payload).toBeNull();
    }
  }
  const rehydrated = decodeContainerWriterProjectionBatch(
    citedWire,
    heldBundles,
    heldLevels,
    heldDirectories,
  );
  expect(rehydrated).toEqual(warmDecoded);
});

test("POST /containers/writer-projections/query rejects metadataDocument linked to a different container", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const child = await createChildContainer({ parent: root, signer: owner });
  const childBundle = await accessManifestFromContainerResponse(child);
  const childMetadataDocumentId =
    asVerifiedContainerManifest(childBundle).state.metadataDocumentId;
  await db
    .delete(containerMetadataDocuments)
    .where(eq(containerMetadataDocuments.containerId, child.containerId));
  await deleteMetadataDocumentRows(childMetadataDocumentId);

  const createReq = await createDocumentRequest({
    documentId: childMetadataDocumentId,
    owner,
    root,
  });
  const createRes = await routeApp.request("/documents", {
    body: JSON.stringify(createReq),
    headers: {
      Authorization: `Bearer ${owner.token}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
  expect(createRes.status).toBe(200);
  expect(isDocumentCreateResponse(await createRes.json())).toBe(true);

  const batchRes = await routeApp.request(
    "/containers/writer-projections/query",
    {
      body: JSON.stringify({
        containerIds: [child.containerId],
        includeMetadataDocument: true,
      }),
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    },
  );
  expect(batchRes.status).toBe(200);
  const wire = await batchRes.json();
  invariant(
    isQueryContainerWriterProjectionsWireResponse(wire),
    "expected valid batch response",
  );
  const decoded = decodeContainerWriterProjectionBatch(wire);
  invariant(decoded, "expected batch to decode");
  const [childItem] = decoded;
  invariant(
    childItem && "projection" in childItem,
    "expected child projection",
  );
  expect(childItem.metadataDocument).toBeUndefined();
  expect(childItem.metadataDocumentFailure).toEqual({
    code: "document_projection_state_invalid",
    error: "Container metadata document link set does not match its container",
    status: 409,
  });
});

test("POST /documents/writer-projections/query batches document projections and per-item failures", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const root = await bootstrapRoot(owner);
  const docA = await createDocument({ owner, root });
  const docB = await createDocument({ owner, root });
  const missingDocId = crypto.randomUUID();
  const documentIds = [docA.id, docB.id, missingDocId];

  const response = await routeApp.request(
    "/documents/writer-projections/query",
    {
      body: JSON.stringify({ documentIds }),
      headers: {
        Authorization: `Bearer ${owner.token}`,
        "Content-Type": "application/json",
      },
      method: "POST",
    },
  );
  expect(response.status).toBe(200);
  const wire = await response.json();
  invariant(
    isQueryDocumentWriterProjectionsWireResponse(wire),
    "expected valid batch document projection response",
  );
  const decoded = decodeDocumentWriterProjectionBatch(wire);
  invariant(decoded, "expected batch document projection to decode");
  expect(decoded).toHaveLength(3);
  expect(decoded[0]).toMatchObject({ documentId: docA.id });
  expect(decoded[1]).toMatchObject({ documentId: docB.id });
  expect(decoded[2]).toEqual({
    documentId: missingDocId,
    failure: {
      code: "document_not_found",
      error: "Document not found",
      status: 404,
    },
  });
});
