import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { createDocumentProjectorRegistry } from "../../../data/documents/documentKinds";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import {
  CALENDAR_TEST_PROJECTORS,
  createCalendarTestDoc,
} from "../../container-contents/calendar/queryCalendar.testFixtures";
import { saveTestContainer } from "../../container-contents/documentQueries/documentQueries.testFixtures";
import {
  createPersistedDocument,
  ensureSearchTestSchemas,
  holdAfterCandidateListing,
} from "../../container-contents/search/searchDocuments.testFixtures";
import { backfillDocumentCalendarIndex } from "./documentCalendarBackfill";

const UPDATED_AT = "2026-08-01T00:00:00.000Z";

async function saveCalendar(execSql: ExecSql, localId: string): Promise<void> {
  const doc = await createCalendarTestDoc({
    calendarName: localId,
    events: [
      {
        fields: { allDay: "true", startDate: "2026-08-12", title: localId },
        id: `${localId}-event`,
      },
    ],
  });
  try {
    await createPersistedDocument({
      containerId: "root-1",
      doc,
      documentKind: "calendar",
      execSql,
      localId,
      projectSearch: false,
      title: localId,
      updatedAt: UPDATED_AT,
    });
  } finally {
    doc.free();
  }
}

test("a fresh calendar backfill covers a document saved after a run it would have joined began", async () => {
  const { close, execSql } = await createTestExecSql("calendar-backfill-fresh");
  const documentProjectors = createDocumentProjectorRegistry(
    CALENDAR_TEST_PROJECTORS,
  );
  try {
    await ensureSearchTestSchemas(execSql);
    await saveTestContainer({
      execSql,
      id: "root-1",
      name: "Root",
      parentId: null,
      timestamp: UPDATED_AT,
    });
    await saveCalendar(execSql, "cal-a");
    const { gated, listed, release } = holdAfterCandidateListing(execSql);

    const earlier = backfillDocumentCalendarIndex(gated, {
      documentProjectors,
    });
    await listed;
    await saveCalendar(execSql, "cal-b");
    const joined = backfillDocumentCalendarIndex(gated, { documentProjectors });
    const fresh = backfillDocumentCalendarIndex(gated, {
      documentProjectors,
      fresh: true,
    });
    release();

    const [earlierStatus, joinedStatus, freshStatus] = await Promise.all([
      earlier,
      joined,
      fresh,
    ]);
    expect(earlierStatus).toMatchObject({ indexedCount: 1, totalCount: 2 });
    expect(joinedStatus).toEqual(earlierStatus);
    expect(freshStatus).toEqual({
      aborted: false,
      indexedCount: 2,
      indexedThisRun: 1,
      totalCount: 2,
    });
  } finally {
    close();
  }
});

test("a fresh calendar backfill stops waiting when its caller aborts, leaving the earlier run alone", async () => {
  const { close, execSql } = await createTestExecSql(
    "calendar-backfill-fresh-abort",
  );
  const documentProjectors = createDocumentProjectorRegistry(
    CALENDAR_TEST_PROJECTORS,
  );
  try {
    await ensureSearchTestSchemas(execSql);
    await saveTestContainer({
      execSql,
      id: "root-1",
      name: "Root",
      parentId: null,
      timestamp: UPDATED_AT,
    });
    await saveCalendar(execSql, "cal-a");
    const { gated, listed, release } = holdAfterCandidateListing(execSql);

    const earlier = backfillDocumentCalendarIndex(gated, {
      documentProjectors,
    });
    await listed;
    const controller = new AbortController();
    const fresh = backfillDocumentCalendarIndex(gated, {
      documentProjectors,
      fresh: true,
      signal: controller.signal,
    });
    controller.abort();
    // Resolves while the earlier run is still held.
    expect(await fresh).toEqual({
      aborted: true,
      indexedCount: 0,
      indexedThisRun: 0,
      totalCount: 0,
    });

    release();
    expect(await earlier).toEqual({
      aborted: false,
      indexedCount: 1,
      indexedThisRun: 1,
      totalCount: 1,
    });
  } finally {
    close();
  }
});
