import { describe, expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { encodeVersionVector, exportUpdatesSince } from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import { createDocumentProjectorRegistry } from "../../../data/documents/documentKinds";
import { addDocumentRow } from "../../../data/documents/documentRowList";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import {
  DOCUMENT_CALENDAR_INDEX_TABLE,
  DOCUMENT_CALENDAR_ITEMS_TABLE,
} from "../../../data/sqlite/schema/documentCalendarSchema";
import { backfillDocumentCalendarIndex } from "../../documents/calendar/documentCalendarBackfill";
import { saveTestContainer } from "../documentQueries/documentQueries.testFixtures";
import {
  createPersistedDocument,
  ensureSearchTestSchemas,
} from "../search/searchDocuments.testFixtures";
import {
  listLocalCalendarSources,
  queryLocalCalendarItems,
} from "./queryCalendar";
import {
  CALENDAR_TEST_PROJECTORS,
  createCalendarTestDoc,
} from "./queryCalendar.testFixtures";

describe("calendar index lifecycle, abort, and incremental sync", () => {
  test("removes calendar index rows on delete/discard, reindexes on edit, and handles abort", async () => {
    const { close, execSql } = await createTestExecSql("calendar-lifecycle");
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "root-1",
        name: "Root",
        parentId: null,
        timestamp: "2026-07-01T00:00:00.000Z",
      });

      const calDoc = await createCalendarTestDoc({
        calendarName: "Work",
        color: "purple",
        events: [
          {
            id: "e1",
            fields: {
              allDay: "true",
              startDate: "2026-07-04",
              title: "Launch",
            },
          },
        ],
      });

      await createPersistedDocument({
        containerId: "root-1",
        doc: calDoc,
        documentId: "remote-cal-1",
        documentKind: "calendar",
        execSql,
        localId: "cal-work",
        projectSearch: false,
        title: "Work",
        updatedAt: "2026-07-01T00:00:00.000Z",
      });

      const registry = createDocumentProjectorRegistry(
        CALENDAR_TEST_PROJECTORS,
      );

      const preAborted = new AbortController();
      preAborted.abort();
      expect(
        await backfillDocumentCalendarIndex(execSql, {
          documentProjectors: registry,
          signal: preAborted.signal,
        }),
      ).toEqual({
        aborted: true,
        indexedCount: 0,
        indexedThisRun: 0,
        totalCount: 0,
      });

      // Concurrent callers single-flight into one pass.
      const [status1, status2] = await Promise.all([
        backfillDocumentCalendarIndex(execSql, {
          documentProjectors: registry,
        }),
        backfillDocumentCalendarIndex(execSql, {
          documentProjectors: registry,
        }),
      ]);
      expect(status1).toEqual({
        aborted: false,
        indexedCount: 1,
        indexedThisRun: 1,
        totalCount: 1,
      });
      expect(status2).toEqual(status1);

      const listed = await listLocalCalendarSources({
        execSql,
        scope: { kind: "global" },
      });
      expect(listed.sources).toHaveLength(1);
      expect(listed.sources[0]?.color).toBe("purple");

      const existingRecord = await sqlDocumentsPersistence.loadDocument(
        execSql,
        "cal-work",
      );
      if (!existingRecord) {
        throw new Error("Expected persisted cal-work record");
      }
      const beforeEdit = encodeVersionVector(calDoc);
      addDocumentRow(
        calDoc,
        "e2",
        {
          allDay: "true",
          startDate: "2026-07-10",
          title: "Retro",
        },
        { at: "2026-07-02T00:00:00.000Z", userId: "user-1" },
      );
      calDoc.commit();
      const editUpdate = bytesToBase64(exportUpdatesSince(calDoc, beforeEdit));
      const updatedVersion = encodeVersionVector(calDoc);
      await sqlDocumentsPersistence.commitDocumentMutation(
        execSql,
        {
          acceptedPendingUpdateIds: [],
          document: {
            ...existingRecord,
            snapshotEndVersion: updatedVersion,
          },
          expectedRecord: existingRecord,
          historyUpdateOrigin: "local",
          historyUpdates: [editUpdate],
          settleAcceptedPendingOnConflict: false,
          updatedAt: "2026-07-02T00:00:00.000Z",
        },
        async () => undefined,
      );

      const resync = await backfillDocumentCalendarIndex(execSql, {
        documentProjectors: registry,
      });
      expect(resync.indexedThisRun).toBe(1);

      const july = await queryLocalCalendarItems({
        execSql,
        rangeEnd: "2026-07-31",
        rangeStart: "2026-07-01",
        scope: { kind: "global" },
      });
      expect(july.items.map((item) => item.title)).toEqual(["Launch", "Retro"]);

      // Discard to shell clears calendar index and item rows atomically.
      await sqlDocumentsPersistence.discardDocumentToShell?.(
        execSql,
        "cal-work",
        "remote-cal-1",
        registry,
      );
      expect(
        await execSql(
          `SELECT local_id FROM "${DOCUMENT_CALENDAR_INDEX_TABLE}"`,
        ),
      ).toEqual([]);
      expect(
        await execSql(
          `SELECT local_id FROM "${DOCUMENT_CALENDAR_ITEMS_TABLE}"`,
        ),
      ).toEqual([]);

      // Unhydrated shell is reported in unhydratedDocumentCount.
      const afterDiscard = await listLocalCalendarSources({
        documentKinds: ["calendar"],
        execSql,
        scope: { kind: "global" },
      });
      expect(afterDiscard).toEqual({
        sources: [],
        unhydratedDocumentCount: 1,
      });

      // Recreate and delete document -> removes calendar rows immediately.
      await createPersistedDocument({
        containerId: "root-1",
        doc: calDoc,
        documentKind: "calendar",
        execSql,
        localId: "cal-work-2",
        projectSearch: false,
        title: "Work 2",
        updatedAt: "2026-07-03T00:00:00.000Z",
      });
      await backfillDocumentCalendarIndex(execSql, {
        documentProjectors: registry,
      });
      await sqlDocumentsPersistence.deleteDocument(
        execSql,
        "cal-work-2",
        async () => undefined,
      );
      expect(
        await execSql(
          `SELECT local_id FROM "${DOCUMENT_CALENDAR_INDEX_TABLE}"`,
        ),
      ).toEqual([]);
      expect(
        await execSql(
          `SELECT local_id FROM "${DOCUMENT_CALENDAR_ITEMS_TABLE}"`,
        ),
      ).toEqual([]);
    } finally {
      close();
    }
  });
});
