import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { saveTestContainer } from "../../container-contents/documentQueries/documentQueries.testFixtures";
import {
  createNoteDoc,
  createPersistedDocument,
  ensureSearchTestSchemas,
  holdAfterCandidateListing,
} from "../../container-contents/search/searchDocuments.testFixtures";
import { backfillDocumentSearchIndex } from "./documentSearchBackfill";

const UPDATED_AT = "2026-08-01T00:00:00.000Z";

async function saveNote(execSql: ExecSql, localId: string): Promise<void> {
  const doc = await createNoteDoc({
    body: `Body of ${localId}`,
    title: localId,
  });
  try {
    await createPersistedDocument({
      containerId: "root-1",
      doc,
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

test("a fresh search backfill covers a document saved after a run it would have joined began", async () => {
  const { close, execSql } = await createTestExecSql("search-backfill-fresh");
  try {
    await ensureSearchTestSchemas(execSql);
    await saveTestContainer({
      execSql,
      id: "root-1",
      name: "Root",
      parentId: null,
      timestamp: UPDATED_AT,
    });
    await saveNote(execSql, "note-a");
    const { gated, listed, release } = holdAfterCandidateListing(execSql);

    const earlier = backfillDocumentSearchIndex(gated);
    await listed;
    await saveNote(execSql, "note-b");
    const joined = backfillDocumentSearchIndex(gated);
    const fresh = backfillDocumentSearchIndex(gated, { fresh: true });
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

test("a fresh search backfill stops waiting when its caller aborts, leaving the earlier run alone", async () => {
  const { close, execSql } = await createTestExecSql(
    "search-backfill-fresh-abort",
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
    await saveNote(execSql, "note-a");
    const { gated, listed, release } = holdAfterCandidateListing(execSql);

    const earlier = backfillDocumentSearchIndex(gated);
    await listed;
    const controller = new AbortController();
    const fresh = backfillDocumentSearchIndex(gated, {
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
