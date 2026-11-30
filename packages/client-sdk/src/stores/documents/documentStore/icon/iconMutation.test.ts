import { expect, test } from "bun:test";
import {
  createDocument,
  encodeVersionVector,
  exportAllUpdates,
  exportUpdatesSince,
} from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import { writeStoredDocumentIcon } from "../../../../data/documents/documentIcon";
import type { DocumentSummary } from "../../../../data/documents/documentSummary";
import { sqlContainerContentsPersistence } from "../../../../data/persistence/container-contents/containerContentsPersistence";
import { sqlDocumentsPersistence } from "../../../../data/persistence/documents/documentsPersistence";
import { createContainerDocumentQueriesFromRuntime } from "../../../../workflows/container-contents/documentQueries";
import { loadDocumentInfo } from "../../../../workflows/container-contents/info/documentInfo";
import { searchLocalDocuments } from "../../../../workflows/container-contents/search/searchDocuments";
import {
  backfillDocumentSearchIndex,
  ensureDocumentSearchSchema,
} from "../../../../workflows/documents";
import { openHistoryTestStore as openStore } from "../history/historyDurability.testFixtures";
import { setDocumentText } from "../mutations";
import { listPendingUpdates, persistDocument } from "../persistence";
import { captureDocumentStoreSyncGeneration } from "../sync/syncGeneration";
import { setDocumentStoreIcon } from "./iconMutation";

const noop = () => undefined;

async function withDatabase(
  name: string,
  run: (
    execSql: Awaited<ReturnType<typeof createTestExecSql>>["execSql"],
  ) => Promise<void>,
): Promise<void> {
  const { close, execSql } = await createTestExecSql(name);
  try {
    await sqlContainerContentsPersistence.ensureSchema(execSql);
    await sqlDocumentsPersistence.ensureSchema(execSql);
    await sqlContainerContentsPersistence.saveContainer(
      execSql,
      {
        effectiveAccessLevel: "admin",
        icon: null,
        id: "container",
        metadataDocumentId: null,
        name: "Root",
        organizationId: "org-1",
        parentId: null,
      },
      null,
    );
    await run(execSql);
  } finally {
    close();
  }
}

test("setDocumentStoreIcon persists custom icons, projects them, and clears metadata when reset to null", async () => {
  await withDatabase("document-icon-roundtrip", async (execSql) => {
    const emitted: DocumentSummary[] = [];
    const state = await openStore(
      execSql,
      "note-icon",
      sqlDocumentsPersistence,
      "Hello icon",
    );
    state.effects = {
      ...state.effects,
      emitPersistedDocument: (_scope, summary) => {
        emitted.push(summary);
      },
    };
    const initialPending = (await listPendingUpdates(state)).length;

    expect(state.snapshot.icon).toBeNull();
    expect(
      await setDocumentStoreIcon(state, noop, "phosphor:rocket-launch"),
    ).toBe(true);
    expect(state.snapshot.icon).toBe("phosphor:rocket-launch");
    expect(state.unsavedLocalEdits).toBe(false);
    expect(emitted.at(-1)?.icon).toBe("phosphor:rocket-launch");
    expect((await listPendingUpdates(state)).length).toBe(initialPending + 1);

    // Repeating the same icon enqueues nothing extra.
    const afterSetPending = (await listPendingUpdates(state)).length;
    expect(
      await setDocumentStoreIcon(state, noop, "  phosphor:rocket-launch "),
    ).toBe(true);
    expect((await listPendingUpdates(state)).length).toBe(afterSetPending);

    // Queries and document info project the custom icon from SQLite.
    const queries = createContainerDocumentQueriesFromRuntime({
      infra: { execSql },
    });
    const summary = await queries.loadDocumentSummary("note-icon");
    expect(summary?.icon).toBe("phosphor:rocket-launch");
    const info = await loadDocumentInfo({
      apiClient: {
        getDocumentEditAttribution: async () => null,
        getDocumentWriterProjection: async () => null,
        listDocumentAttachments: async () => null,
        listDocumentEditAttributionRanges: async () => null,
      },
      execSql,
      localId: "note-icon",
      remoteInfoMode: "never",
      reportSecurityIncident: async () => undefined,
    });
    expect(info.local.icon).toBe("phosphor:rocket-launch");

    // Reopening from durable SQLite history restores the custom icon.
    const reopened = await openStore(
      execSql,
      "note-icon",
      sqlDocumentsPersistence,
    );
    expect(reopened.snapshot.icon).toBe("phosphor:rocket-launch");

    // Clearing the icon deletes the CRDT metadata key and nulls the projection.
    expect(await setDocumentStoreIcon(reopened, noop, null)).toBe(true);
    expect(reopened.snapshot.icon).toBeNull();
    expect(reopened.doc?.getMap("metadata").get("icon")).toBeUndefined();
    expect((await queries.loadDocumentSummary("note-icon"))?.icon).toBeNull();
  });
});

test("setDocumentStoreIcon refuses when read-only or when stillCurrent returns false", async () => {
  await withDatabase("document-icon-guards", async (execSql) => {
    const state = await openStore(
      execSql,
      "note-guard",
      sqlDocumentsPersistence,
      "Guarded",
    );

    expect(
      await setDocumentStoreIcon(state, noop, "phosphor:star", {
        stillCurrent: () => false,
      }),
    ).toBe(false);
    expect(state.snapshot.icon).toBeNull();

    if (state.record) {
      state.record = { ...state.record, effectiveAccessLevel: "read" };
    }
    expect(await setDocumentStoreIcon(state, noop, "phosphor:star")).toBe(
      false,
    );
    expect(state.snapshot.icon).toBeNull();
  });
});

test("unrelated text writes preserve an existing custom icon across projection and search", async () => {
  await withDatabase("document-icon-unrelated-write", async (execSql) => {
    await ensureDocumentSearchSchema(execSql);
    const state = await openStore(
      execSql,
      "note-preserve",
      sqlDocumentsPersistence,
      "Launch plan\nInitial body",
    );

    expect(
      await setDocumentStoreIcon(state, noop, "phosphor:rocket-launch"),
    ).toBe(true);
    expect(state.snapshot.icon).toBe("phosphor:rocket-launch");

    // An ordinary text edit (which omits patch.icon) must preserve the stored icon.
    await setDocumentText(state, noop, "Launch plan\nUpdated body after icon");
    await state.writeChain;

    expect(state.snapshot.icon).toBe("phosphor:rocket-launch");
    const queries = createContainerDocumentQueriesFromRuntime({
      infra: { execSql },
    });
    expect((await queries.loadDocumentSummary("note-preserve"))?.icon).toBe(
      "phosphor:rocket-launch",
    );
    await backfillDocumentSearchIndex(execSql);
    const search = await searchLocalDocuments({
      execSql,
      query: "Launch",
      scope: { kind: "global" },
    });
    expect(search.rows).toHaveLength(1);
    expect(search.rows[0]?.icon).toBe("phosphor:rocket-launch");
    const items = await queries.listContainerItemWindow({
      containerId: "container",
      limit: 10,
      offset: 0,
      sort: { direction: "asc", key: "name" },
    });
    const docRow = items.rows.find((row) => row.itemKind === "document");
    expect(docRow?.icon).toBe("phosphor:rocket-launch");
  });
});

test("pulled peer updates setting and clearing metadata.icon update SQLite projections and search", async () => {
  await withDatabase("document-icon-peer-sync", async (execSql) => {
    await ensureDocumentSearchSchema(execSql);
    const state = await openStore(
      execSql,
      "note-peer-sync",
      sqlDocumentsPersistence,
      "Orbital checklist\nStage one",
    );
    const localDoc = state.doc;
    if (!localDoc) {
      throw new Error("Expected initialized local Loro document.");
    }

    const peerDoc = await createDocument("peer-device");
    try {
      peerDoc.import(exportAllUpdates(localDoc));
      const baseVersion = encodeVersionVector(peerDoc);

      // Peer device sets a custom icon and exports the Loro delta.
      expect(writeStoredDocumentIcon(peerDoc, "phosphor:star")).toBe(true);
      peerDoc.commit();
      const setIconDelta = exportUpdatesSince(peerDoc, baseVersion);

      // Local device imports the peer update and persists the projected record.
      localDoc.import(setIconDelta);
      const setGeneration = captureDocumentStoreSyncGeneration(state, localDoc);
      if (!setGeneration) {
        throw new Error("Expected active document store sync generation.");
      }
      await persistDocument(state, localDoc, {}, {}, setGeneration);

      expect(state.snapshot.icon).toBe("phosphor:star");
      const queries = createContainerDocumentQueriesFromRuntime({
        infra: { execSql },
      });
      expect((await queries.loadDocumentSummary("note-peer-sync"))?.icon).toBe(
        "phosphor:star",
      );
      await backfillDocumentSearchIndex(execSql);
      const afterSetSearch = await searchLocalDocuments({
        execSql,
        query: "Orbital",
        scope: { kind: "global" },
      });
      expect(afterSetSearch.rows[0]?.icon).toBe("phosphor:star");

      // Peer device clears the icon back to default (deletes metadata.icon).
      const afterSetVersion = encodeVersionVector(peerDoc);
      expect(writeStoredDocumentIcon(peerDoc, null)).toBe(true);
      peerDoc.commit();
      const clearIconDelta = exportUpdatesSince(peerDoc, afterSetVersion);

      localDoc.import(clearIconDelta);
      const clearGeneration = captureDocumentStoreSyncGeneration(
        state,
        localDoc,
      );
      if (!clearGeneration) {
        throw new Error("Expected active document store sync generation.");
      }
      await persistDocument(state, localDoc, {}, {}, clearGeneration);

      expect(state.snapshot.icon).toBeNull();
      expect((await queries.loadDocumentSummary("note-peer-sync"))?.icon).toBe(
        null,
      );
      await backfillDocumentSearchIndex(execSql);
      const afterClearSearch = await searchLocalDocuments({
        execSql,
        query: "Orbital",
        scope: { kind: "global" },
      });
      expect(afterClearSearch.rows[0]?.icon).toBeNull();
    } finally {
      peerDoc.free();
    }
  });
});
