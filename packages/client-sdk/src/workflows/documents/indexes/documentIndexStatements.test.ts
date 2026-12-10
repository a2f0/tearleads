import { expect, test } from "bun:test";
import { createDocument } from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  createDocumentProjectorRegistry,
  initializeStoredDocumentKind,
} from "../../../data/documents/documentKinds";
import { addDocumentRow } from "../../../data/documents/documentRowList";
import { syncContainerSearchIndex } from "../../../data/persistence/container-contents/containerSearchIndexPersistence";
import {
  CONTAINER_SEARCH_FTS_TRIGRAM_TABLE,
  CONTAINER_SEARCH_FTS_WORD_TABLE,
} from "../../../data/sqlite/schema/containerSearchSchema";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import {
  CALENDAR_TEST_PROJECTORS,
  createCalendarTestDoc,
} from "../../container-contents/calendar/queryCalendar.testFixtures";
import { saveTestContainer } from "../../container-contents/documentQueries/documentQueries.testFixtures";
import {
  assertFtsIntegrity,
  createNoteDoc,
} from "../../container-contents/search/searchDocuments.testFixtures";
import { backfillDocumentCalendarIndex } from "../calendar/documentCalendarBackfill";
import { backfillDocumentSearchIndex } from "../search/documentSearchBackfill";
import {
  editIndexTestDocument,
  INDEX_TEST_UPDATED_AT,
  recordingExecSql,
  saveIndexTestDocument,
  saveIndexTestRoot,
} from "./documentIndex.testFixtures";

const ROW_ATTRIBUTION = { at: INDEX_TEST_UPDATED_AT, userId: "user-1" };

test("indexing one document for search reads its entry state once and probes no schema", async () => {
  const { close, execSql } = await createTestExecSql("index-statements-search");
  const doc = await createNoteDoc({ body: "First body", title: "note-a" });
  try {
    await saveIndexTestRoot(execSql);
    const recording = recordingExecSql(execSql);
    // Schema ensures run once per connection; keep them out of the counts.
    await backfillDocumentSearchIndex(recording.execSql);

    await saveIndexTestDocument(execSql, "note-a", doc);
    const created = await recording.record(() =>
      backfillDocumentSearchIndex(recording.execSql),
    );
    // One read, the content row (its rowid comes back from the insert), and
    // one entry in each FTS5 table.
    expect(created.inWriteTransaction).toEqual([
      "entry-state",
      "search-content",
      "search-fts",
      "search-fts",
    ]);
    expect(created.kinds).not.toContain("schema-probe");

    await editIndexTestDocument(execSql, "note-a", doc, () => {
      doc.getText("text").insert(0, "Edited ");
    });
    const updated = await recording.record(() =>
      backfillDocumentSearchIndex(recording.execSql),
    );
    // The same read supplies the old text each FTS5 delete needs.
    expect(updated.inWriteTransaction).toEqual([
      "entry-state",
      "search-fts",
      "search-fts",
      "search-content",
      "search-fts",
      "search-fts",
    ]);
    expect(updated.kinds).not.toContain("schema-probe");
    await assertFtsIntegrity(execSql);
    // The whole pass: the scan it starts from, the candidate list, the
    // document's history read (five), the write transaction, and the counts
    // it ends on.
    expect(created.total).toBe(14);
    expect(updated.total).toBe(16);

    // Nothing to index: one scan gives the counts and finds no orphan.
    const idle = await recording.record(() =>
      backfillDocumentSearchIndex(recording.execSql),
    );
    expect(idle.total).toBe(1);
  } finally {
    doc.free();
    close();
  }
});

test("indexing one document for the calendar reads its entry state once and skips item writes it has none for", async () => {
  const { close, execSql } = await createTestExecSql(
    "index-statements-calendar",
  );
  const documentProjectors = createDocumentProjectorRegistry(
    CALENDAR_TEST_PROJECTORS,
  );
  const backfill = (target: ExecSql) =>
    backfillDocumentCalendarIndex(target, { documentProjectors });
  const doc = await createCalendarTestDoc({
    calendarName: "cal-a",
    events: [],
  });
  try {
    await saveIndexTestRoot(execSql);
    const recording = recordingExecSql(execSql);
    await backfill(recording.execSql);

    await saveIndexTestDocument(execSql, "cal-a", doc, "calendar");
    const withoutItems = await recording.record(() =>
      backfill(recording.execSql),
    );
    // No items before or after: only the ledger row is written.
    expect(withoutItems.inWriteTransaction).toEqual([
      "entry-state",
      "calendar-index",
    ]);
    expect(withoutItems.kinds).not.toContain("schema-probe");

    await editIndexTestDocument(execSql, "cal-a", doc, () => {
      addDocumentRow(
        doc,
        "event-1",
        { allDay: "true", startDate: "2026-08-12", title: "Launch" },
        ROW_ATTRIBUTION,
      );
    });
    const firstItem = await recording.record(() => backfill(recording.execSql));
    expect(firstItem.inWriteTransaction).toEqual([
      "entry-state",
      "calendar-index",
      "calendar-items",
      "calendar-fts",
      "calendar-fts",
    ]);

    await editIndexTestDocument(execSql, "cal-a", doc, () => {
      addDocumentRow(
        doc,
        "event-2",
        { allDay: "true", startDate: "2026-08-13", title: "Review" },
        ROW_ATTRIBUTION,
      );
    });
    const replaced = await recording.record(() => backfill(recording.execSql));
    // Existing items: both FTS5 deletes and the row delete precede the insert.
    expect(replaced.inWriteTransaction).toEqual([
      "entry-state",
      "calendar-index",
      "calendar-fts",
      "calendar-fts",
      "calendar-items",
      "calendar-items",
      "calendar-fts",
      "calendar-fts",
    ]);
    expect(
      await execSql(
        `SELECT item_key FROM document_calendar_items ORDER BY item_key`,
      ),
    ).toEqual([{ item_key: "event:event-1" }, { item_key: "event:event-2" }]);
    for (const table of [
      "document_calendar_items_fts_word",
      "document_calendar_items_fts_trigram",
    ]) {
      await execSql(
        `INSERT INTO "${table}"("${table}") VALUES('integrity-check')`,
      );
    }
    expect(withoutItems.total).toBe(12);
    expect(firstItem.total).toBe(15);
    expect(replaced.total).toBe(18);

    const idle = await recording.record(() => backfill(recording.execSql));
    expect(idle.total).toBe(1);
  } finally {
    doc.free();
    close();
  }
});

test("a pass that indexes none of its candidates still counts again", async () => {
  const { close, execSql } = await createTestExecSql("index-statements-skip");
  const documentProjectors = createDocumentProjectorRegistry([
    {
      extractCalendarItems: () => {
        throw new Error("extractor exploded");
      },
      kind: "broken_kind",
    },
  ]);
  const backfill = (target: ExecSql) =>
    backfillDocumentCalendarIndex(target, { documentProjectors });
  const doc = await createDocument("index-statements-skip");
  try {
    initializeStoredDocumentKind(doc, "broken_kind");
    doc.commit();
    await saveIndexTestRoot(execSql);
    const recording = recordingExecSql(execSql);
    await backfill(recording.execSql);
    await saveIndexTestDocument(execSql, "broken", doc, "broken_kind");

    const skipped = await recording.record(() => backfill(recording.execSql));
    expect(skipped.value).toEqual({
      aborted: false,
      indexedCount: 0,
      indexedThisRun: 0,
      totalCount: 1,
    });
    // The starting scan, the candidate list, the document's history read
    // (five), and the closing count: a listed candidate that was not indexed
    // may have moved a count.
    expect(skipped.total).toBe(8);
  } finally {
    doc.free();
    close();
  }
});

test("indexing one container reads the diff once under the lock and nothing per change", async () => {
  const { close, execSql } = await createTestExecSql(
    "index-statements-container",
  );
  try {
    await saveIndexTestRoot(execSql);
    const recording = recordingExecSql(execSql);
    await syncContainerSearchIndex(recording.execSql);

    await saveTestContainer({
      execSql,
      id: "folder-1",
      name: "Plans",
      parentId: "root-1",
      timestamp: INDEX_TEST_UPDATED_AT,
    });
    const created = await recording.record(() =>
      syncContainerSearchIndex(recording.execSql),
    );
    expect(created.inWriteTransaction).toEqual([
      "container-diff",
      "container-content",
      "container-fts",
      "container-fts",
    ]);
    // The unlocked diff, then the transaction: seven statements in all.
    expect(created.total).toBe(7);
    const idle = await recording.record(() =>
      syncContainerSearchIndex(recording.execSql),
    );
    expect(idle.total).toBe(1);

    await saveTestContainer({
      execSql,
      id: "folder-1",
      name: "Roadmap",
      parentId: "root-1",
      timestamp: INDEX_TEST_UPDATED_AT,
    });
    const renamed = await recording.record(() =>
      syncContainerSearchIndex(recording.execSql),
    );
    expect(renamed.inWriteTransaction).toEqual([
      "container-diff",
      "container-fts",
      "container-fts",
      "container-content",
      "container-fts",
      "container-fts",
    ]);
    expect(renamed.kinds).not.toContain("schema-probe");
    for (const table of [
      CONTAINER_SEARCH_FTS_WORD_TABLE,
      CONTAINER_SEARCH_FTS_TRIGRAM_TABLE,
    ]) {
      await execSql(
        `INSERT INTO "${table}"("${table}") VALUES('integrity-check')`,
      );
    }
    expect(
      await execSql(
        `SELECT c.container_id FROM "${CONTAINER_SEARCH_FTS_WORD_TABLE}" f
           JOIN container_search_content c ON c.search_rowid = f.rowid
          WHERE "${CONTAINER_SEARCH_FTS_WORD_TABLE}" MATCH '"roadmap"*'`,
      ),
    ).toEqual([{ container_id: "folder-1" }]);
  } finally {
    close();
  }
});

/**
 * Runs `raced` once around the pass's candidate list: what another tab on the
 * same database does before the pass lists, or between its list and writes.
 */
function racingAtCandidateList(
  execSql: ExecSql,
  when: "before" | "after",
  raced: () => Promise<unknown>,
): ExecSql {
  let ran = false;
  return (async (
    sql: string,
    bind?: Parameters<ExecSql>[1],
    options?: { rowMode?: "object" | "array" },
  ) => {
    const lists = !ran && /ORDER BY d\.local_id ASC\s+LIMIT \?/u.test(sql);
    if (lists) ran = true;
    if (lists && when === "before") await raced();
    const result = await execSql(sql, bind, options);
    if (lists && when === "after") await raced();
    return result;
  }) as ExecSql;
}

for (const when of ["before", "after"] as const) {
  test(`a pass whose candidate another writer indexed ${when} it listed reports the counts as they are`, async () => {
    const search = await createTestExecSql(`index-raced-search-${when}`);
    const calendar = await createTestExecSql(`index-raced-calendar-${when}`);
    const documentProjectors = createDocumentProjectorRegistry(
      CALENDAR_TEST_PROJECTORS,
    );
    const note = await createNoteDoc({ title: "note-raced" });
    const calendarDoc = await createCalendarTestDoc({
      calendarName: "cal-raced",
      events: [],
    });
    // This pass began with one document to index and indexed none: its
    // result and last progress must say one of one, not the zero of one it
    // started from.
    const caughtUp = {
      aborted: false,
      indexedCount: 1,
      indexedThisRun: 0,
      totalCount: 1,
    };
    try {
      await saveIndexTestRoot(search.execSql);
      await backfillDocumentSearchIndex(search.execSql);
      await saveIndexTestDocument(search.execSql, "note-raced", note);
      const progress: Array<{ indexedCount: number; totalCount: number }> = [];
      expect(
        await backfillDocumentSearchIndex(
          racingAtCandidateList(search.execSql, when, () =>
            backfillDocumentSearchIndex(search.execSql),
          ),
          { onProgress: (counts) => progress.push(counts) },
        ),
      ).toEqual(caughtUp);
      expect(progress.at(-1)).toEqual({ indexedCount: 1, totalCount: 1 });

      await saveIndexTestRoot(calendar.execSql);
      await backfillDocumentCalendarIndex(calendar.execSql, {
        documentProjectors,
      });
      await saveIndexTestDocument(
        calendar.execSql,
        "cal-raced",
        calendarDoc,
        "calendar",
      );
      expect(
        await backfillDocumentCalendarIndex(
          racingAtCandidateList(calendar.execSql, when, () =>
            backfillDocumentCalendarIndex(calendar.execSql, {
              documentProjectors,
            }),
          ),
          { documentProjectors },
        ),
      ).toEqual(caughtUp);
    } finally {
      note.free();
      calendarDoc.free();
      search.close();
      calendar.close();
    }
  });
}
