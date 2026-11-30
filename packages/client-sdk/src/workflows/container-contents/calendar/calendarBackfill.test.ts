import { describe, expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportUpdatesSince,
} from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  createDocumentProjectorRegistry,
  initializeStoredDocumentKind,
} from "../../../data/documents/documentKinds";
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
import { queryLocalCalendarItems } from "./queryCalendar";
import {
  CALENDAR_TEST_PROJECTORS,
  createCalendarTestDoc,
} from "./queryCalendar.testFixtures";

describe("calendar backfill concurrency, null extractors, orphans, batching, and retries", () => {
  test("stamps empty ledger rows when extractCalendarItems returns null and prunes orphans", async () => {
    const { close, execSql } = await createTestExecSql(
      "calendar-null-extractor-and-orphans",
    );
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "root-1",
        name: "Root",
        parentId: null,
        timestamp: "2026-06-01T00:00:00.000Z",
      });

      let extractCalls = 0;
      const nullProjectors = createDocumentProjectorRegistry([
        {
          kind: "dynamic_dated",
          extractCalendarItems: () => {
            extractCalls += 1;
            return null;
          },
        },
      ]);

      const doc = await createDocument("dyn-1");
      initializeStoredDocumentKind(doc, "dynamic_dated", nullProjectors);
      doc.commit();
      await createPersistedDocument({
        containerId: "root-1",
        doc,
        documentKind: "dynamic_dated",
        execSql,
        localId: "dyn-doc-1",
        projectSearch: false,
        title: "Dynamic",
        updatedAt: "2026-06-01T00:00:00.000Z",
      });

      // Seed an orphaned ledger + item row for a non-existent document.
      await execSql(
        `INSERT INTO "${DOCUMENT_CALENDAR_INDEX_TABLE}"
           (local_id, index_version, snapshot_end_version, is_calendar_source)
         VALUES ('orphan-1', 1, 'v0', 1)`,
      );
      await execSql(
        `INSERT INTO "${DOCUMENT_CALENDAR_ITEMS_TABLE}"
           (local_id, item_key, category, title, all_day, start_date, end_date)
         VALUES ('orphan-1', 'event:1', 'event', 'Ghost', 1, '2026-06-10', '2026-06-10')`,
      );

      const first = await backfillDocumentCalendarIndex(execSql, {
        documentProjectors: nullProjectors,
      });
      expect(first).toEqual({
        aborted: false,
        indexedCount: 1,
        indexedThisRun: 1,
        totalCount: 1,
      });
      expect(extractCalls).toBe(1);

      // Orphan rows were pruned.
      expect(
        await execSql(
          `SELECT local_id FROM "${DOCUMENT_CALENDAR_INDEX_TABLE}" WHERE local_id = 'orphan-1'`,
        ),
      ).toEqual([]);
      expect(
        await execSql(
          `SELECT local_id FROM "${DOCUMENT_CALENDAR_ITEMS_TABLE}" WHERE local_id = 'orphan-1'`,
        ),
      ).toEqual([]);

      // Second pass does not re-restore or re-extract the null-returning document.
      const second = await backfillDocumentCalendarIndex(execSql, {
        documentProjectors: nullProjectors,
      });
      expect(second).toEqual({
        aborted: false,
        indexedCount: 1,
        indexedThisRun: 0,
        totalCount: 1,
      });
      expect(extractCalls).toBe(1);
    } finally {
      close();
    }
  });

  test("indexes more than one batch of 16, handles mid-run aborts, and honors mismatched-registry waits", async () => {
    const { close, execSql } = await createTestExecSql(
      "calendar-backfill-batching-and-abort",
    );
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "root-1",
        name: "Root",
        parentId: null,
        timestamp: "2026-06-01T00:00:00.000Z",
      });

      const docCount = 18;
      for (let i = 0; i < docCount; i += 1) {
        const padded = String(i).padStart(2, "0");
        const calDoc = await createCalendarTestDoc({
          calendarName: `Cal ${padded}`,
          events: [
            {
              id: `e-${padded}`,
              fields: {
                allDay: "true",
                startDate: "2026-09-10",
                title: `Event ${padded}`,
              },
            },
          ],
        });
        await createPersistedDocument({
          containerId: "root-1",
          doc: calDoc,
          documentKind: "calendar",
          execSql,
          localId: `cal-${padded}`,
          projectSearch: false,
          title: `Cal ${padded}`,
          updatedAt: "2026-06-01T00:00:00.000Z",
        });
      }

      const registryA = createDocumentProjectorRegistry(
        CALENDAR_TEST_PROJECTORS,
      );
      const registryB = createDocumentProjectorRegistry(
        CALENDAR_TEST_PROJECTORS,
      );

      // Caller 1 aborts after first progress report while caller 2 stays active;
      // caller 3 uses a different registry and aborts while waiting.
      const abortCaller1 = new AbortController();
      const abortMismatch = new AbortController();
      let sawProgress = false;
      const run1 = backfillDocumentCalendarIndex(execSql, {
        documentProjectors: registryA,
        onProgress: (progress) => {
          if (!sawProgress && progress.indexedCount > 0) {
            sawProgress = true;
            abortCaller1.abort();
          }
        },
        signal: abortCaller1.signal,
      });
      const run2 = backfillDocumentCalendarIndex(execSql, {
        documentProjectors: registryA,
      });
      const mismatchWait = backfillDocumentCalendarIndex(execSql, {
        documentProjectors: registryB,
        signal: abortMismatch.signal,
      });
      abortMismatch.abort();

      const [res1, res2, resMismatch] = await Promise.all([
        run1,
        run2,
        mismatchWait,
      ]);
      expect(resMismatch.aborted).toBe(true);
      expect(res2).toEqual({
        aborted: false,
        indexedCount: docCount,
        indexedThisRun: docCount,
        totalCount: docCount,
      });
      expect(res1.indexedCount).toBe(docCount);

      // A lone caller that aborts stops the pass cleanly; an active caller
      // joining an already-aborting run restarts and completes all docs.
      await execSql(`DELETE FROM "${DOCUMENT_CALENDAR_INDEX_TABLE}"`);
      const soloAbort = new AbortController();
      const soloResult = await backfillDocumentCalendarIndex(execSql, {
        documentProjectors: registryA,
        onProgress: () => {
          soloAbort.abort();
        },
        signal: soloAbort.signal,
      });
      expect(soloResult.aborted).toBe(true);
      expect(soloResult.indexedCount).toBeLessThan(docCount);

      const abortingController = new AbortController();
      const abortingRun = backfillDocumentCalendarIndex(execSql, {
        documentProjectors: registryA,
        signal: abortingController.signal,
      });
      abortingController.abort();
      const freshRun = backfillDocumentCalendarIndex(execSql, {
        documentProjectors: registryA,
      });
      const [, freshResult] = await Promise.all([abortingRun, freshRun]);
      expect(freshResult).toEqual({
        aborted: false,
        indexedCount: docCount,
        indexedThisRun: expect.any(Number),
        totalCount: docCount,
      });
    } finally {
      close();
    }
  });

  test("retries indexing when snapshot_end_version advances concurrently during restore", async () => {
    const { close, execSql } = await createTestExecSql(
      "calendar-version-race-retry",
    );
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "root-1",
        name: "Root",
        parentId: null,
        timestamp: "2026-06-01T00:00:00.000Z",
      });

      const calDoc = await createCalendarTestDoc({
        calendarName: "Race Cal",
        events: [
          {
            id: "e1",
            fields: {
              allDay: "true",
              startDate: "2026-10-01",
              title: "Original",
            },
          },
        ],
      });
      await createPersistedDocument({
        containerId: "root-1",
        doc: calDoc,
        documentKind: "calendar",
        execSql,
        localId: "cal-race",
        projectSearch: false,
        title: "Race Cal",
        updatedAt: "2026-06-01T00:00:00.000Z",
      });

      const existing = await sqlDocumentsPersistence.loadDocument(
        execSql,
        "cal-race",
      );
      if (!existing) {
        throw new Error("Expected cal-race record");
      }

      let injectedConcurrentEdit = false;
      let commitPromise: Promise<unknown> | null = null;
      const raceProjectors = createDocumentProjectorRegistry([
        {
          kind: "calendar",
          extractCalendarItems: (input) => {
            if (!injectedConcurrentEdit) {
              injectedConcurrentEdit = true;
              const before = encodeVersionVector(calDoc);
              addDocumentRow(
                calDoc,
                "e2",
                {
                  allDay: "true",
                  startDate: "2026-10-02",
                  title: "Concurrent Edit",
                },
                { at: "2026-06-02T00:00:00.000Z", userId: "user-1" },
              );
              calDoc.commit();
              const update = bytesToBase64(exportUpdatesSince(calDoc, before));
              const nextVersion = encodeVersionVector(calDoc);
              commitPromise = sqlDocumentsPersistence.commitDocumentMutation(
                execSql,
                {
                  acceptedPendingUpdateIds: [],
                  document: {
                    ...existing,
                    snapshotEndVersion: nextVersion,
                  },
                  expectedRecord: existing,
                  historyUpdateOrigin: "local",
                  historyUpdates: [update],
                  settleAcceptedPendingOnConflict: false,
                  updatedAt: "2026-06-02T00:00:00.000Z",
                },
                async () => undefined,
              );
            }
            const base = CALENDAR_TEST_PROJECTORS[0]?.extractCalendarItems;
            return base ? base(input) : null;
          },
        },
      ]);

      const status = await backfillDocumentCalendarIndex(execSql, {
        documentProjectors: raceProjectors,
      });
      await commitPromise;
      expect(status).toEqual({
        aborted: false,
        indexedCount: 1,
        indexedThisRun: 1,
        totalCount: 1,
      });

      const octItems = await queryLocalCalendarItems({
        execSql,
        rangeEnd: "2026-10-31",
        rangeStart: "2026-10-01",
        scope: { kind: "global" },
      });
      expect(octItems.items.map((item) => item.title)).toEqual([
        "Original",
        "Concurrent Edit",
      ]);
    } finally {
      close();
    }
  });

  test("chunks inserts past the SQLite bind limit (>58 items) and isolates throwing extractors", async () => {
    const { close, execSql } = await createTestExecSql(
      "calendar-multibatch-insert-and-throw",
    );
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "root-1",
        name: "Root",
        parentId: null,
        timestamp: "2026-06-01T00:00:00.000Z",
      });

      const events = Array.from({ length: 65 }, (_, index) => ({
        fields: {
          allDay: "true",
          startDate: "2026-11-15",
          title: `Bulk Event ${String(index).padStart(2, "0")}`,
        },
        id: `bulk-${index}`,
      }));
      const bigCal = await createCalendarTestDoc({
        calendarName: "Big Calendar",
        events,
      });
      await createPersistedDocument({
        containerId: "root-1",
        doc: bigCal,
        documentKind: "calendar",
        execSql,
        localId: "cal-z-big",
        projectSearch: false,
        title: "Big Calendar",
        updatedAt: "2026-06-01T00:00:00.000Z",
      });

      const throwingDoc = await createDocument("throwing-doc");
      initializeStoredDocumentKind(throwingDoc, "broken_kind");
      throwingDoc.commit();
      await createPersistedDocument({
        containerId: "root-1",
        doc: throwingDoc,
        documentKind: "broken_kind",
        execSql,
        localId: "cal-a-broken",
        projectSearch: false,
        title: "Broken",
        updatedAt: "2026-06-01T00:00:00.000Z",
      });

      const projectors = createDocumentProjectorRegistry([
        ...CALENDAR_TEST_PROJECTORS,
        {
          kind: "broken_kind",
          extractCalendarItems: () => {
            throw new Error("extractor exploded");
          },
        },
      ]);

      const status = await backfillDocumentCalendarIndex(execSql, {
        documentProjectors: projectors,
      });
      expect(status).toEqual({
        aborted: false,
        indexedCount: 1,
        indexedThisRun: 1,
        totalCount: 2,
      });

      const queried = await queryLocalCalendarItems({
        execSql,
        rangeEnd: "2026-11-30",
        rangeStart: "2026-11-01",
        scope: { kind: "global" },
      });
      expect(queried.items).toHaveLength(65);
    } finally {
      close();
    }
  });
});
