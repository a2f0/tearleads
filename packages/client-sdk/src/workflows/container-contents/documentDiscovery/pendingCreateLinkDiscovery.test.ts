import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { deriveStableDocumentId } from "../../../data/documents/shared/stableDocumentId";
import { DocumentContainerProjectionRepository as Links } from "../../../data/persistence/container-contents/documentContainerProjectionPersistence";
import { releaseDeferredDocumentDiscoveries } from "../../../data/persistence/documents/deferredDocumentDiscoveries";
import { DocumentDiscoveryEvidenceRepository } from "../../../data/persistence/documents/documentDiscoveryEvidencePersistence";
import {
  sqlDocumentsPersistence as documents,
  upsertDiscoveredDocumentsWithDeferredIds,
} from "../../../data/persistence/documents/documentsPersistence";
import {
  discoverContainerDocuments,
  laneLister,
  nullContainerDocumentWatermarks,
} from "./documentDiscovery.testUtils";
import { createDiscoveredDocumentVerifier } from "./documentDiscoveryEvidence";
import type { DiscoverContainerDocumentsOptions } from "./documentDiscoveryTypes";

test("discovery preserves pending-create links while discovering unrelated documents", async () => {
  const { execSql, close } = await createTestExecSql(
    "pending-create-link-discovery",
  );
  try {
    await documents.ensureSchema(execSql);
    const localId = "pending-private-note";
    const documentId = await deriveStableDocumentId(localId);
    await documents.saveDocument(execSql, {
      id: localId,
      accessEpoch: 1,
      containerId: "private-container",
      documentId: null,
      text: "private edits",
      snapshotEndVersion: "",
    });
    await new Links(execSql).replaceDocumentLinks(documentId, [
      "private-container",
    ]);
    const options: DiscoverContainerDocumentsOptions = {
      ...nullContainerDocumentWatermarks,
      containerId: "shared-container",
      listContainerDocumentLanes: laneLister(async () => ({
        hasMore: false,
        nextWatermark: null,
        tombstones: [],
        items: [documentId, "unrelated-document"].map((id) => ({
          id,
          createdAt: "2026-09-12T00:00:00.000Z",
          updatedAt: "2026-09-12T00:00:00.000Z",
          currentAccessEpoch: 1,
          currentAccessStateHash: "1".repeat(64),
          updateCount: 0,
          linkedContainerIds: ["shared-container"],
          referencedPrincipals: [],
        })),
      })),
      replaceDocumentLinksBatch: (inputs) =>
        new Links(execSql).replaceDocumentLinksBatch(inputs),
      upsertDiscoveredDocuments: (inputs) =>
        upsertDiscoveredDocumentsWithDeferredIds(execSql, inputs),
    };
    await discoverContainerDocuments(options);
    expect(await new Links(execSql).listLinkedContainerIds(documentId)).toEqual(
      ["private-container"],
    );
    expect(
      await new Links(execSql).listLinkedContainerIds("unrelated-document"),
    ).toEqual(["shared-container"]);
    expect(await documents.loadDocument(execSql, localId)).toMatchObject({
      containerId: "private-container",
      documentId: null,
      text: "private edits",
    });
  } finally {
    close();
  }
});

const MOVED_HEAD = {
  organizationId: "org",
  accessEpoch: 3,
  accessStateHash: "moved-head",
  linkedContainerIds: ["moved-container"],
};

/**
 * A create still pending on this device, whose committed document a peer
 * moved to `moved-container`, with the evidence store that stages listings.
 */
async function pendingMovedCreate(name: string) {
  const { execSql, close } = await createTestExecSql(name);
  await documents.ensureSchema(execSql);
  const localId = `${name}-note`;
  const record = {
    id: localId,
    accessEpoch: 1,
    containerId: "birth-container",
    documentId: null,
    text: "unsent",
    snapshotEndVersion: "",
  };
  await documents.saveDocument(execSql, record);
  const store = new DocumentDiscoveryEvidenceRepository(execSql, () => 0);
  const documentId = await deriveStableDocumentId(localId);
  return {
    close,
    documentId,
    execSql,
    localId,
    store,
    /** The create's retry adopts the document: the record takes its id. */
    takeId: async () => {
      await documents.saveDocument(execSql, { ...record, documentId });
      return releaseDeferredDocumentDiscoveries(execSql, documentId);
    },
    verify: createDiscoveredDocumentVerifier(
      "org",
      async () => MOVED_HEAD,
      async () => 1,
      store,
    ),
  };
}

// A peer moved the document to another folder before this device's create,
// whose response was lost, was retried. The device lists that folder first.
test("a listing deferred for a pending create stays staged until the record takes its id", async () => {
  const { close, documentId, execSql, localId, store, takeId, verify } =
    await pendingMovedCreate("pending-create-listing-deferral");
  try {
    let listed = true;
    const options: DiscoverContainerDocumentsOptions = {
      ...nullContainerDocumentWatermarks,
      beginDocumentDiscovery: () => store.begin(),
      containerId: "moved-container",
      listContainerDocumentLanes: laneLister(async () => ({
        hasMore: false,
        nextWatermark: null,
        tombstones: [],
        // The watermark has passed the document by the second listing.
        items: listed
          ? [
              {
                id: documentId,
                createdAt: "2026-12-12T00:00:00.000Z",
                updatedAt: "2026-12-12T00:00:00.000Z",
                currentAccessEpoch: 3,
                currentAccessStateHash: "moved-head",
                updateCount: 1,
                linkedContainerIds: ["moved-container"],
                referencedPrincipals: [],
              },
            ]
          : [],
      })),
      replaceDocumentLinksBatch: (inputs) =>
        new Links(execSql).replaceDocumentLinksBatch(inputs),
      upsertDiscoveredDocuments: (inputs) =>
        upsertDiscoveredDocumentsWithDeferredIds(execSql, inputs),
      verifyDiscoveredDocuments: verify,
    };
    const placement = async () => ({
      containerId: (await documents.loadDocument(execSql, localId))
        ?.containerId,
      links: await new Links(execSql).listLinkedContainerIds(documentId),
      staged: await store.hasPending(["moved-container"]),
    });
    const untouched = {
      containerId: "birth-container",
      links: [],
      staged: true,
    };

    await discoverContainerDocuments(options);
    expect(await placement()).toEqual(untouched);

    // While the create is pending the staged listing backs off.
    listed = false;
    await discoverContainerDocuments(options);
    expect(await placement()).toEqual(untouched);

    // The create's retry adopts the document, and the record takes its id.
    await takeId();
    await discoverContainerDocuments(options);
    expect(await placement()).toEqual({
      containerId: "moved-container",
      links: ["moved-container"],
      staged: false,
    });
  } finally {
    close();
  }
});

// The pass deferred the document while its create was pending, and commits
// after the record took its id and released the listing.
test("a pass that deferred a document before its create settled does not back the released listing off", async () => {
  const { close, documentId, execSql, store, takeId, verify } =
    await pendingMovedCreate("pending-create-stale-deferral");
  try {
    const verification = await verify(
      [
        {
          accessEpoch: 3,
          accessStateHash: "moved-head",
          containerId: "moved-container",
          createdAt: "2026-12-12T00:00:00.000Z",
          documentId,
          linkedContainerIds: ["moved-container"],
          listedContainerIds: ["moved-container"],
        },
      ],
      ["moved-container"],
      await store.begin(),
    );
    const { deferredDocumentIds } =
      await upsertDiscoveredDocumentsWithDeferredIds(
        execSql,
        verification.inputs,
      );
    expect([...deferredDocumentIds]).toEqual([documentId]);

    expect(await takeId()).toEqual(["moved-container"]);
    expect(await verification.commit(deferredDocumentIds)).toBe(false);

    // Still due: the stale verdict did not put it back behind a backoff.
    expect(
      (await store.pending(["moved-container"], 10)).map(
        (candidate) => candidate.documentId,
      ),
    ).toEqual([documentId]);
  } finally {
    close();
  }
});
