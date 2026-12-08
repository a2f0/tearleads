import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { waitFor } from "../../../test/helpers/data/waitFor";
import { createDocumentProjectorRegistry } from "../../data/documents/documentKinds";
import { createDomainScope } from "../../data/shared/domainScope";
import {
  emitPersistedDocument,
  emitPersistedDocumentDeletion,
} from "../../stores/documents/registry";
import { Tearleads } from "../../Tearleads";
import {
  CALENDAR_TEST_PROJECTORS,
  createCalendarTestDoc,
} from "../../workflows/container-contents/calendar/queryCalendar.testFixtures";
import { saveTestContainer } from "../../workflows/container-contents/documentQueries/documentQueries.testFixtures";
import {
  createNoteDoc,
  createPersistedDocument,
  ensureSearchTestSchemas,
  searchRowId,
} from "../../workflows/container-contents/search/searchDocuments.testFixtures";
import type { ContainerContents } from "../containerContents";
import type { InternalRuntime } from "../runtime/workflowRuntime";
import { createDocumentIndexesHost } from "./documentIndexesHost";

const UPDATED_AT = "2026-08-01T00:00:00.000Z";

test("a retained device-first scope indexes saved documents for search and calendar", async () => {
  const databaseId = "device-first-document-indexes";
  const { close, execSql } = await createTestExecSql(databaseId);
  const loggedErrors: string[] = [];
  const sdk = new Tearleads({
    database: { execSql, id: databaseId },
    documentProjectors: createDocumentProjectorRegistry(
      CALENDAR_TEST_PROJECTORS,
    ),
    logger: {
      log: () => undefined,
      logError: (message) => {
        loggedErrors.push(String(message));
      },
    },
  });
  const docs: Array<{ free(): void }> = [];
  try {
    await ensureSearchTestSchemas(execSql);
    await saveTestContainer({
      execSql,
      id: "root-1",
      name: "Root",
      parentId: null,
      timestamp: UPDATED_AT,
    });
    const calendarDoc = await createCalendarTestDoc({
      calendarName: "Personal",
      color: "teal",
      events: [
        {
          fields: {
            allDay: "true",
            startDate: "2026-08-12",
            title: "Flight",
          },
          id: "e1",
        },
      ],
    });
    docs.push(calendarDoc);
    await createPersistedDocument({
      containerId: "root-1",
      doc: calendarDoc,
      documentKind: "calendar",
      execSql,
      localId: "cal-1",
      projectSearch: false,
      title: "Personal",
      updatedAt: UPDATED_AT,
    });

    const { documentIndexes } = sdk.deviceFirst.open();
    const release = documentIndexes.retain();
    await waitFor(() => {
      const { calendar, search } = documentIndexes.getSnapshot();
      return (
        calendar.state.status === "ready" && search.state.status === "ready"
      );
    }, "the initial passes did not finish");
    expect(documentIndexes.getSnapshot().calendar.state).toEqual({
      indexedCount: 1,
      status: "ready",
      totalCount: 1,
    });
    const items = await sdk.containerContents.queryCalendarItems({
      rangeEnd: "2026-08-31",
      rangeStart: "2026-08-01",
      scope: { kind: "global" },
    });
    expect(items.items.map((item) => item.title)).toEqual(["Flight"]);

    // A later save reaches the index through the scope's persisted-document
    // notification, whichever write path made it.
    const noteDoc = await createNoteDoc({
      body: "Packing list",
      title: "Trip",
    });
    docs.push(noteDoc);
    await createPersistedDocument({
      containerId: "root-1",
      doc: noteDoc,
      execSql,
      localId: "note-1",
      projectSearch: false,
      title: "Trip",
      updatedAt: UPDATED_AT,
    });
    const searchRevision = documentIndexes.getSnapshot().search.revision;
    emitPersistedDocument(sdk.runtime.input().state.domainScope, {
      containerId: "root-1",
      documentId: null,
      documentKind: "note",
      id: "note-1",
      title: "Trip",
      updatedAt: UPDATED_AT,
    });
    await waitFor(
      () => documentIndexes.getSnapshot().search.revision > searchRevision,
      "the saved document did not start a pass",
    );
    const found = await sdk.containerContents.searchDocuments({
      query: "Packing",
      scope: { kind: "global" },
    });
    expect(found.rows.map(searchRowId)).toEqual(["note-1"]);

    // A deletion refreshes too, so hosts re-run queries over the index.
    const calendarRevision = documentIndexes.getSnapshot().calendar.revision;
    emitPersistedDocumentDeletion(
      sdk.runtime.input().state.domainScope,
      "note-1",
    );
    await waitFor(
      () => documentIndexes.getSnapshot().calendar.revision > calendarRevision,
      "the deletion did not start a pass",
    );
    expect(loggedErrors).toEqual([]);
    release();
  } finally {
    for (const doc of docs) doc.free();
    sdk.dispose();
    close();
  }
});

test("a pass never joins a backfill run another caller began earlier", async () => {
  const seen: Array<{ fresh?: boolean | undefined }> = [];
  const record = async (options?: { fresh?: boolean | undefined }) => {
    seen.push({ fresh: options?.fresh });
    return {
      aborted: false,
      indexedCount: 0,
      indexedThisRun: 0,
      totalCount: 0,
    };
  };
  const host = createDocumentIndexesHost({
    containerContents: {
      ensureDocumentCalendarIndex: record,
      ensureDocumentSearchIndex: record,
    } as unknown as ContainerContents,
    domainScope: createDomainScope(),
    runtimeService: {} as InternalRuntime,
    subscribeToRuntime: () => () => undefined,
  });
  const { signal } = new AbortController();
  await host.runPass("search", { signal });
  await host.runPass("calendar", { signal });
  expect(seen).toEqual([{ fresh: true }, { fresh: true }]);
});
