import { describe, expect, test } from "bun:test";
import {
  type ContainerDocumentQueries,
  type DocumentSummary,
  syncedContainerDocumentObjectSyncState,
} from "@tearleads/client-sdk";
import { loadVisibleFavoriteDocumentRows } from "./resolveFavoriteDocuments";

function createQueries(options: {
  readonly linkedByDocumentId?: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly orphanedByLocalId?: ReadonlyMap<string, DocumentSummary>;
  readonly placedByKey?: ReadonlyMap<string, DocumentSummary>;
  readonly summariesByLocalId: ReadonlyMap<string, DocumentSummary>;
}): ContainerDocumentQueries {
  const stub: Pick<
    ContainerDocumentQueries,
    | "listLinkedContainerIdsByDocumentIds"
    | "loadContainerDocumentSummary"
    | "loadDocumentSummary"
    | "loadDocumentSyncState"
    | "loadOrphanedDocumentSummary"
  > = {
    listLinkedContainerIdsByDocumentIds: async (documentIds) => {
      const result = new Map<string, ReadonlyArray<string>>();
      for (const documentId of documentIds) {
        result.set(
          documentId,
          options.linkedByDocumentId?.get(documentId) ?? [],
        );
      }
      return result;
    },
    loadContainerDocumentSummary: async ({ containerId, documentId }) =>
      options.placedByKey?.get(`${containerId}:${documentId}`) ?? null,
    loadDocumentSummary: async (localId) =>
      options.summariesByLocalId.get(localId) ?? null,
    loadDocumentSyncState: async () => syncedContainerDocumentObjectSyncState,
    loadOrphanedDocumentSummary: async ({ localId }) =>
      options.orphanedByLocalId?.get(localId) ?? null,
  };
  return stub as ContainerDocumentQueries;
}

describe("loadVisibleFavoriteDocumentRows", () => {
  test("enforces container visibility, tombstone holds, hidden kinds, linked fallback, and verified orphans", async () => {
    const visibleDoc: DocumentSummary = {
      containerId: "visible-folder",
      documentId: "remote-visible",
      documentKind: "note",
      id: "doc-visible",
      title: "Visible Note",
      updatedAt: "2026-02-01T00:00:00.000Z",
    };
    const hiddenProfileDoc: DocumentSummary = {
      containerId: "visible-folder",
      documentId: "remote-profile",
      documentKind: "organization_profile",
      id: "doc-profile",
      title: "Org Profile",
      updatedAt: "2026-02-01T00:00:00.000Z",
    };
    const revokedDoc: DocumentSummary = {
      containerId: "revoked-folder",
      documentId: "remote-revoked",
      documentKind: "note",
      id: "doc-revoked",
      title: "Revoked Note",
      updatedAt: "2026-02-01T00:00:00.000Z",
    };
    const heldPrimaryLinkedDoc: DocumentSummary = {
      containerId: "visible-folder",
      documentId: "remote-linked",
      documentKind: "note",
      id: "doc-held-linked",
      title: "Linked Fallback Note",
      updatedAt: "2026-02-02T00:00:00.000Z",
    };
    const unplacedOrphanDoc: DocumentSummary = {
      containerId: null,
      documentId: "remote-orphan",
      documentKind: "note",
      id: "doc-orphan",
      title: "Recovered Note",
      updatedAt: "2026-02-03T00:00:00.000Z",
    };
    const unplacedForeignDoc: DocumentSummary = {
      containerId: null,
      documentId: "remote-foreign",
      documentKind: "note",
      id: "doc-foreign-orphan",
      title: "Foreign Orphan",
      updatedAt: "2026-02-03T00:00:00.000Z",
    };

    const queries = createQueries({
      linkedByDocumentId: new Map([
        ["remote-linked", ["visible-folder", "other-visible-folder"]],
        // Even if an unplaced doc still has a link entry, Explorer's non-orphan
        // route loader rejects containerId === null, so it must stay orphan-scoped.
        ["remote-foreign", ["visible-folder"]],
      ]),
      orphanedByLocalId: new Map([[unplacedOrphanDoc.id, unplacedOrphanDoc]]),
      placedByKey: new Map([
        ["visible-folder:remote-visible", visibleDoc],
        // Primary placement for remote-linked is held (absent), secondary is live.
        [
          "other-visible-folder:remote-linked",
          { ...heldPrimaryLinkedDoc, containerId: "other-visible-folder" },
        ],
      ]),
      summariesByLocalId: new Map([
        [visibleDoc.id, visibleDoc],
        [hiddenProfileDoc.id, hiddenProfileDoc],
        [revokedDoc.id, revokedDoc],
        [heldPrimaryLinkedDoc.id, heldPrimaryLinkedDoc],
        [unplacedOrphanDoc.id, unplacedOrphanDoc],
        [unplacedForeignDoc.id, unplacedForeignDoc],
      ]),
    });

    const rows = await loadVisibleFavoriteDocumentRows({
      currentOrganizationId: "org-1",
      documentQueries: queries,
      localIds: [
        visibleDoc.id,
        hiddenProfileDoc.id,
        revokedDoc.id,
        heldPrimaryLinkedDoc.id,
        unplacedOrphanDoc.id,
        unplacedForeignDoc.id,
      ],
      visibleContainerIds: new Set(["visible-folder", "other-visible-folder"]),
    });

    expect(Array.from(rows.keys()).sort()).toEqual([
      "doc-held-linked",
      "doc-orphan",
      "doc-visible",
    ]);
    expect(rows.get("doc-visible")?.containerId).toBe("visible-folder");
    expect(rows.get("doc-held-linked")?.containerId).toBe(
      "other-visible-folder",
    );
    expect(rows.get("doc-orphan")?.containerId).toBeNull();
  });
});
