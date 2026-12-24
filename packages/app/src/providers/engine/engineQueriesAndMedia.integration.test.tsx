import { afterEach, expect, test } from "bun:test";
import type { ContainerDocumentQueries } from "@tearleads/client-sdk";
import {
  createEngineDocumentQueries,
  inspectEngineDocumentBlame,
  listEngineAllDocuments,
  listEngineDocumentHistoryEntries,
  loadEngineDocumentSummary,
  loadEngineRecoverySummary,
  openEngineDocumentHistory,
  pullEngineDocumentHistoryPage,
  readRecordField,
} from "@tearleads/client-sdk/engine-workflows";
import { cleanup } from "@testing-library/react";
import {
  createWorkflowTransportHarness,
  makeBaseSyncStatus,
  openEngineClientForTest,
} from "../../../test/helpers/engineIntegrationHarness";
import { projectFavoritesEngineSlice } from "../../mini-apps/favorites/hooks/projectFavoritesEngineSlice";
import { loadCurrentSelfContactIdentityFromEngine } from "../../stores/contacts/currentSelfContactIdentity";
import { mapEngineSecurityIncident } from "../../stores/security-incidents/useSecurityIncidentsLedger";
import { searchEngineCalendarItems } from "./engineCalendarSearch";
import { getOrCreateEngineDocumentIndexes } from "./engineDocumentIndexes";
import {
  queryEngineCalendarData,
  searchEngineDocuments,
} from "./engineSearchAndCalendar";
import {
  getOrCreateEngineBlobStore,
  getOrCreateEngineThumbnails,
} from "./engineThumbnails";

afterEach(cleanup);

test("Rust SQLite serves index backfill, scoped search, calendar, summaries, history, blame, blobs, thumbnails, and self-contact candidates", async () => {
  const client = await openEngineClientForTest({
    runtimePeerSeed: "wave7b-queries-peer",
  });
  try {
    await client.dispatch({
      method: "upsertContainer",
      params: {
        displayName: "Projects",
        id: "c-proj",
        organizationId: "org-q1",
      },
    });
    await client.dispatch({
      method: "saveDocument",
      params: {
        containerId: "c-proj",
        documentKind: "note",
        localId: "doc-note-1",
        organizationId: "org-q1",
        text: "Roadmap Alpha\nQuarterly roadmap alpha milestones",
      },
    });
    await client.dispatch({
      method: "saveDocument",
      params: {
        containerId: "c-proj",
        documentKind: "calendar",
        fields: { name: "Roadmap" },
        localId: "doc-cal-1",
        organizationId: "org-q1",
        rows: [
          {
            fields: {
              allDay: "false",
              endDate: "2026-05-10",
              endTime: "11:00",
              notes: "Bring slides",
              startDate: "2026-05-10",
              startTime: "10:00",
              timeZone: "UTC",
              title: "Alpha Review",
            },
            id: "ev-1",
          },
        ],
      },
    });

    // Index backfill via runIndexBackfillBatch cursor loop.
    const indexes = getOrCreateEngineDocumentIndexes(client, () => undefined);
    const release = indexes.retain();
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(indexes.getSnapshot().search.state.status).toBe("ready");
    release();

    // listAllDocuments + loadDocumentSummary.
    const allDocs = await listEngineAllDocuments(client);
    expect(allDocs.some((d) => d.id === "doc-note-1")).toBe(true);
    const summary = await loadEngineDocumentSummary(client, "doc-note-1");
    expect(summary?.title).toContain("Roadmap Alpha");

    // Scoped searchDocumentsDetailed.
    const searchRes = await searchEngineDocuments(client, {
      allowEmptyQuery: true,
      currentOrganizationId: "org-q1",
      itemKinds: ["document", "container"],
      limit: 20,
      offset: 0,
      query: "Alpha",
      scope: { kind: "global" },
      sort: { direction: "desc", key: "relevance" },
    });
    expect(searchRes).not.toBeNull();
    expect(searchRes?.rows.length).toBeGreaterThan(0);

    // Enriched queryCalendarDetailed + listCalendarSources + calendar search.
    const calData = await queryEngineCalendarData(client, {
      categories: ["event"],
      currentOrganizationId: "org-q1",
      documentKinds: ["calendar"],
      rangeEnd: "2026-05-31",
      rangeStart: "2026-05-01",
      scope: { kind: "global" },
      visibleSystemSlots: [],
    });
    expect(calData).not.toBeNull();
    expect(calData?.items.some((item) => item.localId === "doc-cal-1")).toBe(
      true,
    );
    const calSearch = await searchEngineCalendarItems(client, {
      categories: ["event"],
      currentOrganizationId: "org-q1",
      documentKinds: ["calendar"],
      excludedSourceLocalIds: [],
      limit: 10,
      query: "Alpha",
      scope: { kind: "global" },
      visibleSystemSlots: [],
    });
    expect(calSearch).not.toBeNull();

    // Document history inspection + blame + history entries.
    const opened = await openEngineDocumentHistory(client, "doc-note-1");
    expect(opened.supported).toBe(true);
    expect(opened.history).not.toBeNull();
    if (opened.history) {
      expect(opened.history.stops.length).toBeGreaterThan(0);
      await opened.history.ensureStopLoaded?.(0);
      expect(opened.history.viewAt(0).title).toContain("Roadmap Alpha");
      opened.history.close();
    }
    const blame = await inspectEngineDocumentBlame(client, {
      localId: "doc-note-1",
    });
    expect(blame).not.toBeNull();
    const entries = await listEngineDocumentHistoryEntries(
      client,
      "doc-note-1",
    );
    expect(entries.length).toBeGreaterThan(0);

    // Blob store & thumbnail metadata/bytes round-trip on Rust SQLite.
    const blobStore = getOrCreateEngineBlobStore(client);
    const payload = new Uint8Array([1, 2, 3, 4]);
    await blobStore.writeBytes("blob-k1", payload);
    expect(Array.from((await blobStore.readBytes("blob-k1")) ?? [])).toEqual([
      1, 2, 3, 4,
    ]);
    const byteSource = await blobStore.openByteSource("blob-k1");
    expect(byteSource?.byteLength).toBe(4);
    expect(Array.from((await byteSource?.read(1, 2)) ?? [])).toEqual([2, 3]);
    await blobStore.deleteBytes("blob-k1");
    expect(await blobStore.readBytes("blob-k1")).toBeNull();

    const thumbnails = getOrCreateEngineThumbnails(client);
    const changedKeys: Array<string | null> = [];
    const unsubThumb = thumbnails.subscribeChanges((key) => {
      changedKeys.push(key);
    });
    const recorded = await thumbnails.record({
      images: [{ bytes: new Uint8Array([9, 8, 7]), size: "small" }],
      mimeType: "image/webp",
      status: "ready",
      storageKey: "img-key-1",
    });
    expect(recorded?.status).toBe("ready");
    expect(changedKeys).toEqual(["img-key-1"]);
    const thumbRead = await thumbnails.read("img-key-1", "small");
    expect(thumbRead?.mimeType).toBe("image/webp");
    expect(Array.from(thumbRead?.bytes ?? [])).toEqual([9, 8, 7]);
    expect(await thumbnails.listCandidates({ limit: 10 })).toBeTruthy();
    expect(await thumbnails.delete("img-key-1")).toBe(true);
    expect(await thumbnails.getMetadata("img-key-1")).toBeNull();
    unsubThumb();

    // Self-contact identity candidates.
    const selfIdentity = await loadCurrentSelfContactIdentityFromEngine(
      client,
      "fp-self-1",
    );
    expect(selfIdentity.localIds.has(selfIdentity.localId)).toBe(true);
  } finally {
    await client.close();
  }
});

test("pending writes, recovery summary, favorites projection, security incidents, and history page pull map engine responses", async () => {
  const harness = createWorkflowTransportHarness({
    onCommand: (command) => {
      if (command.method === "listPendingWrites") {
        return {
          kind: "pendingWrites",
          result: {
            heldPlaces: [],
            localIntents: [],
            orphanedDocumentCount: 2,
            orphanedDocumentIds: ["doc-orphan-1", "doc-orphan-2"],
            pendingAttachments: [],
            queuedUpdates: [
              {
                appKind: "documents",
                containerId: "c-1",
                documentId: "doc-remote-1",
                documentKind: "note",
                lastTry: null,
                localId: "doc-1",
                newestCreatedAt: "2026-01-01T00:00:00Z",
                oldestCreatedAt: "2026-01-01T00:00:00Z",
                organizationId: "org-1",
                syncFailureAttemptedAt: null,
                syncFailureCode: null,
                syncFailureMessage: null,
                title: "Pending Update Note",
                updateCount: 1,
              },
            ],
            retainedRecoveryFolderCount: 1,
            retainedRecoveryFolderIds: ["c-rec-1"],
            totalCount: 4,
          },
        };
      }
      if (command.method === "listRecoveryFolders") {
        return {
          kind: "recoveryFolders",
          recoveryFolders: [
            {
              containerId: "c-rec-1",
              documentCount: 1,
              hasStructuralIntent: false,
              icon: null,
              name: "Lost Folder",
              organizationId: "org-1",
              pendingUpdateCount: 1,
              primaryDocumentId: null,
              reason: "revoked",
              revision: "rev-1",
              updatedAt: "2026-01-01T00:00:00Z",
            },
          ],
        };
      }
      if (command.method === "listLocalSyncNotices") {
        return {
          kind: "localSyncNotices",
          notices: [
            {
              createdAt: "2026-01-01T00:00:00Z",
              id: "n-1",
              kind: "container_revoked",
              message: "Access revoked",
              objectId: "c-rec-1",
              organizationId: "org-1",
              refusalCode: "container_revoked",
            },
          ],
        };
      }
      if (command.method === "listLocalIntents") {
        return { intents: [], kind: "localIntents" };
      }
      if (command.method === "dismissLocalSyncNotice") {
        return {
          kind: "localSyncNoticeDismissed",
          result: { dismissed: true, id: command.noticeId },
        };
      }
      if (command.method === "discardRecoveryFolder") {
        return {
          kind: "recoveryFolderDiscarded",
          result: { containerId: command.containerId, discarded: true },
        };
      }
      if (command.method === "listPendingDownloads") {
        return {
          items: [
            {
              documentId: "doc-dl-1",
              kind: "content",
              lastError: null,
              localId: "local-dl-1",
              objectKind: "document",
              reason: "initial",
              title: "Pending Note",
            },
          ],
          kind: "pendingDownloads",
        };
      }
      if (command.method === "syncPullDocumentPage") {
        queueMicrotask(() => {
          harness.emitSyncStatus(
            makeBaseSyncStatus({
              lastWorkflowResult: {
                kind: "documentPullPage",
                ok: true,
                requestId: 501,
                response: {
                  acceptedOutgoingUpdateIds: [],
                  commitLsn: "lsn-3",
                  commitLsnTracked: true,
                  contentKeyBundles: [],
                  documentId: command.frontier.documentId,
                  pullPage: {
                    hasMore: false,
                    nextCursor: null,
                    throughUpdateCount: 3,
                    throughUpdateId: "upd-3",
                  },
                  updates: [],
                },
              },
              pendingHttpRequestId: null,
            }),
          );
        });
        return {
          kind: "syncStatus",
          status: makeBaseSyncStatus({ pendingHttpRequestId: 501 }),
        };
      }
      return { kind: "closed" };
    },
  });

  try {
    const recovery = await loadEngineRecoverySummary(harness.client, {
      currentOrganizationId: "org-1",
    });
    expect(recovery?.orphanedDocumentCount).toBe(2);
    expect(recovery?.retainedFolderCount).toBe(1);
    expect(recovery?.noticeCount).toBe(1);

    const queries = createEngineDocumentQueries(
      harness.client,
      {} as ContainerDocumentQueries,
    );
    expect(
      await queries.hasOrphanedDocuments({ currentOrganizationId: "org-1" }),
    ).toBe(true);
    expect(await queries.listPendingWrites()).toHaveLength(1);
    expect(await queries.listPendingDownloads()).toHaveLength(1);
    expect(
      await queries.listRecoveryFolders({ currentOrganizationId: "org-1" }),
    ).toHaveLength(1);
    expect(await queries.dismissLocalSyncNotice("n-1")).toBe(true);
    expect(
      await queries.discardRecoveryFolder({
        containerId: "c-rec-1",
        organizationId: "org-1",
        revision: "rev-1",
      }),
    ).toBe(true);

    const pulled = await pullEngineDocumentHistoryPage(harness.client, {
      contentKeyEpoch: 1,
      documentId: "doc-remote-1",
      expectedLinkSetManifestHash: "link-hash-1",
      expectedTargetHash: "target-hash-1",
    });
    expect(pulled.pullPage.throughUpdateCount).toBe(3);

    const favProjected = projectFavoritesEngineSlice({
      error: null,
      revision: 1,
      slice: "favorites",
      state: {
        containers: [
          {
            displayName: "Starred Folder",
            effectiveAccessLevel: "write",
            id: "c-fav",
            localUpdatedAt: "2026-01-01T00:00:00Z",
            organizationId: "org-1",
            parentId: null,
            rootLaneMember: true,
            systemSlot: null,
          },
        ],
        documents: [
          {
            containerId: "c-fav",
            documentId: "doc-fav-remote",
            documentKind: "note",
            effectiveAccessLevel: "write",
            localId: "doc-fav",
            title: "Starred Note",
            updatedAt: "2026-01-01T00:00:00Z",
          },
        ],
      },
      status: "ready",
    });
    expect(favProjected?.ready).toBe(true);
    expect(favProjected?.nodesById.get("c-fav")?.kind).toBe("container");
    expect(favProjected?.documentsByLocalId.get("doc-fav")?.name).toBe(
      "Starred Note",
    );

    const incident = mapEngineSecurityIncident({
      code: "signature_mismatch",
      detectedAt: "2026-01-01T00:00:00Z",
      evidenceHashes: { hash: "abc" },
      id: "inc-1",
      lastDetectedAt: "2026-01-02T00:00:00Z",
      objectId: "doc-1",
      objectKind: "document",
      occurrenceCount: 2,
      operation: "sync",
      organizationId: "org-1",
      trustDomain: "https://api.example.test",
    });
    expect(readRecordField(incident.evidenceHashes, "hash")).toBe("abc");
    expect(incident.objectKind).toBe("document");
  } finally {
    await harness.client.close();
  }
});
