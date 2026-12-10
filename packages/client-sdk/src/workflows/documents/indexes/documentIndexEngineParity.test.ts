import { expect, test } from "bun:test";
import { openNativeMemoryDatabase } from "@tearleads/core/native";
import { createTestExecSql } from "@tearleads/test-utils";
import { createDocumentProjectorRegistry } from "../../../data/documents/documentKinds";
import { addDocumentRow } from "../../../data/documents/documentRowList";
import { syncContainerSearchIndex } from "../../../data/persistence/container-contents/containerSearchIndexPersistence";
import { createExecSql, type ExecSql } from "../../../data/sqlite/sqlSchema";
import {
  CALENDAR_TEST_PROJECTORS,
  createCalendarTestDoc,
} from "../../container-contents/calendar/queryCalendar.testFixtures";
import { saveTestContainer } from "../../container-contents/documentQueries/documentQueries.testFixtures";
import { createNoteDoc } from "../../container-contents/search/searchDocuments.testFixtures";
import { backfillDocumentCalendarIndex } from "../calendar/documentCalendarBackfill";
import { backfillDocumentSearchIndex } from "../search/documentSearchBackfill";
import {
  editIndexTestDocument,
  INDEX_TEST_UPDATED_AT,
  type IndexStatement,
  recordingExecSql,
  saveIndexTestDocument,
  saveIndexTestRoot,
} from "./documentIndex.testFixtures";

const FTS_TABLES = [
  "container_search_fts_trigram",
  "container_search_fts_word",
  "document_calendar_items_fts_trigram",
  "document_calendar_items_fts_word",
  "document_search_fts_trigram",
  "document_search_fts_word",
];

/**
 * Creates, edits, and removes one note, one calendar, and one folder, running
 * every index pass in between, and reports each pass's statements and result
 * with what the index tables then hold.
 */
async function runIndexScenario(execSql: ExecSql) {
  const documentProjectors = createDocumentProjectorRegistry(
    CALENDAR_TEST_PROJECTORS,
  );
  const recording = recordingExecSql(execSql);
  const passes: Array<{
    readonly kinds: ReadonlyArray<IndexStatement>;
    readonly results: ReadonlyArray<unknown>;
  }> = [];
  const runPasses = async () => {
    const results: unknown[] = [];
    const { kinds } = await recording.record(async () => {
      await syncContainerSearchIndex(recording.execSql);
      results.push(await backfillDocumentSearchIndex(recording.execSql));
      results.push(
        await backfillDocumentCalendarIndex(recording.execSql, {
          documentProjectors,
        }),
      );
    });
    passes.push({ kinds, results });
  };
  const saveFolder = (name: string) =>
    saveTestContainer({
      execSql,
      id: "folder-1",
      name,
      parentId: "root-1",
      timestamp: INDEX_TEST_UPDATED_AT,
    });

  const note = await createNoteDoc({ body: "First body", title: "note-a" });
  const calendar = await createCalendarTestDoc({
    calendarName: "cal-a",
    events: [],
  });
  try {
    await saveIndexTestRoot(execSql);
    // Schema ensures run once per connection; keep them out of the passes.
    await runPasses();
    passes.length = 0;

    await saveFolder("Plans");
    await saveIndexTestDocument(execSql, "note-a", note);
    await saveIndexTestDocument(execSql, "cal-a", calendar, "calendar");
    await runPasses();

    await saveFolder("Roadmap");
    await editIndexTestDocument(execSql, "note-a", note, () => {
      note.getText("text").insert(0, "Edited ");
    });
    await editIndexTestDocument(execSql, "cal-a", calendar, () => {
      addDocumentRow(
        calendar,
        "event-1",
        { allDay: "true", startDate: "2026-08-12", title: "Launch" },
        { at: INDEX_TEST_UPDATED_AT, userId: "user-1" },
      );
    });
    await runPasses();

    // Rows the passes must prune: neither document is indexable any more.
    await execSql("DELETE FROM document_projection");
    await execSql("DELETE FROM containers WHERE id = 'folder-1'");
    await runPasses();
    await runPasses();

    for (const table of FTS_TABLES) {
      await execSql(
        `INSERT INTO "${table}"("${table}") VALUES('integrity-check')`,
      );
    }
    return {
      passes,
      rows: {
        calendar: await execSql(
          "SELECT local_id FROM document_calendar_index ORDER BY local_id",
        ),
        containers: await execSql(
          "SELECT container_id, name FROM container_search_content ORDER BY container_id",
        ),
        items: await execSql(
          "SELECT local_id, item_key FROM document_calendar_items ORDER BY item_key",
        ),
        search: await execSql(
          "SELECT local_id, title FROM document_search_content ORDER BY local_id",
        ),
      },
    };
  } finally {
    note.free();
    calendar.free();
  }
}

test("index passes issue the same statements and store the same rows on the native engine", async () => {
  const wasm = await createTestExecSql("index-engine-parity");
  const native = openNativeMemoryDatabase();
  try {
    const onWasm = await runIndexScenario(wasm.execSql);
    const onNative = await runIndexScenario(
      createExecSql({ exec: async (options) => native.exec(options) }),
    );
    expect(onNative).toEqual(onWasm);
    // The scenario indexed, re-indexed, and pruned on both: search covers
    // both documents, the calendar index only the calendar.
    expect(onWasm.passes.map((pass) => pass.results)).toMatchObject([
      [{ indexedThisRun: 2 }, { indexedThisRun: 1 }],
      [{ indexedThisRun: 2 }, { indexedThisRun: 1 }],
      [{ totalCount: 0 }, { totalCount: 0 }],
      [{ totalCount: 0 }, { totalCount: 0 }],
    ]);
    expect(onWasm.rows).toEqual({
      calendar: [],
      containers: [{ container_id: "root-1", name: "Root" }],
      items: [],
      search: [],
    });
  } finally {
    native.close();
    wasm.close();
  }
});
