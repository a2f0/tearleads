import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import type { DocumentSummary } from "../../../../data/documents/documentSummary";
import { sqlContainerContentsPersistence } from "../../../../data/persistence/container-contents/containerContentsPersistence";
import { sqlDocumentsPersistence } from "../../../../data/persistence/documents/documentsPersistence";
import { createContainerDocumentQueriesFromRuntime } from "../../../../workflows/container-contents/documentQueries";
import { loadDocumentInfo } from "../../../../workflows/container-contents/info/documentInfo";
import { openHistoryTestStore as openStore } from "../history/historyDurability.testFixtures";
import { listPendingUpdates } from "../persistence";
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
    expect(await setDocumentStoreIcon(state, noop, "rocket-launch")).toBe(true);
    expect(state.snapshot.icon).toBe("rocket-launch");
    expect(state.unsavedLocalEdits).toBe(false);
    expect(emitted.at(-1)?.icon).toBe("rocket-launch");
    expect((await listPendingUpdates(state)).length).toBe(initialPending + 1);

    // Repeating the same icon enqueues nothing extra.
    const afterSetPending = (await listPendingUpdates(state)).length;
    expect(await setDocumentStoreIcon(state, noop, "  rocket-launch ")).toBe(
      true,
    );
    expect((await listPendingUpdates(state)).length).toBe(afterSetPending);

    // Queries and document info project the custom icon from SQLite.
    const queries = createContainerDocumentQueriesFromRuntime({
      infra: { execSql },
    });
    const summary = await queries.loadDocumentSummary("note-icon");
    expect(summary?.icon).toBe("rocket-launch");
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
    expect(info.local.icon).toBe("rocket-launch");

    // Reopening from durable SQLite history restores the custom icon.
    const reopened = await openStore(
      execSql,
      "note-icon",
      sqlDocumentsPersistence,
    );
    expect(reopened.snapshot.icon).toBe("rocket-launch");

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
      await setDocumentStoreIcon(state, noop, "star", {
        stillCurrent: () => false,
      }),
    ).toBe(false);
    expect(state.snapshot.icon).toBeNull();

    if (state.record) {
      state.record = { ...state.record, effectiveAccessLevel: "read" };
    }
    expect(await setDocumentStoreIcon(state, noop, "star")).toBe(false);
    expect(state.snapshot.icon).toBeNull();
  });
});
