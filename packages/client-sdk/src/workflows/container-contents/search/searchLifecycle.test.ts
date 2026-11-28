import { describe, expect, test } from "bun:test";
import { createDocument } from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  createDocumentProjectorRegistry,
  initializeStoredDocumentKind,
  writeStoredDocumentFields,
} from "../../../data/documents/documentKinds";
import {
  DOCUMENT_SEARCH_INDEX_VERSION,
  DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
  joinDocumentSearchParts,
} from "../../../data/documents/documentSearchProjection";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import { ensureDocumentSearchSchema } from "../../../data/persistence/documents/internal/documentSearchIndexPersistence";
import { backfillDocumentSearchIndex } from "../../documents/search/documentSearchBackfill";
import { saveTestContainer } from "../documentQueries/documentQueries.testFixtures";
import { searchLocalDocuments } from "./searchDocuments";
import {
  assertFtsIntegrity,
  createNoteDoc,
  createPersistedDocument,
  ensureSearchTestSchemas,
} from "./searchDocuments.testFixtures";

describe("hybrid FTS5 index lifecycle & lazy backfill", () => {
  test("keeps FTS5 indexes in sync across updates, deletes, discards, and lazy backfill with custom sensitive-field projectors", async () => {
    const { close, execSql } = await createTestExecSql("search-lifecycle");
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "folder-1",
        name: "Vault",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      });

      // Pre-existing document saved WITHOUT a search projection (simulating upgrade).
      const secretDoc = await createDocument("search-test-peer");
      initializeStoredDocumentKind(secretDoc, "passcode");
      writeStoredDocumentFields(secretDoc, "passcode", {
        label: "Bank Login",
        notes: "Checking account",
        password: "SuperSecretPassword999",
        username: "alice@example.com",
      });
      secretDoc.commit();
      try {
        await createPersistedDocument({
          containerId: "folder-1",
          doc: secretDoc,
          documentKind: "passcode",
          execSql,
          localId: "doc-secret",
          projectSearch: false,
          title: "Bank Login",
          updatedAt: "2026-01-05T00:00:00.000Z",
        });
      } finally {
        secretDoc.free();
      }

      const readField = (
        fields: Readonly<Record<string, unknown>>,
        key: string,
        fallback = "",
      ): string => String(fields[key] ?? fallback);
      const customProjectors = createDocumentProjectorRegistry([
        {
          extractSearchText: ({ structuredFields, title }) => ({
            attachmentText: "",
            bodyText: "",
            structuredText: joinDocumentSearchParts(
              [
                readField(structuredFields, "username"),
                readField(structuredFields, "notes"),
              ],
              DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
            ),
            title,
          }),
          kind: "passcode",
          label: "passcode",
          project: ({ structuredFields }) => ({
            fieldValidationIssues: [],
            structuredFields: {
              label: readField(structuredFields, "label"),
              notes: readField(structuredFields, "notes"),
              password: readField(structuredFields, "password"),
              username: readField(structuredFields, "username"),
            },
            title: readField(structuredFields, "label", "Untitled passcode"),
          }),
          untitledTitle: "Untitled passcode",
        },
      ]);

      const progressEvents: Array<{
        indexedCount: number;
        totalCount: number;
      }> = [];
      const status = await backfillDocumentSearchIndex(execSql, {
        documentProjectors: customProjectors,
        onProgress: (progress) => progressEvents.push(progress),
      });
      expect(status).toEqual({
        aborted: false,
        indexedCount: 1,
        indexedThisRun: 1,
        totalCount: 1,
      });
      expect(progressEvents.length).toBeGreaterThanOrEqual(2);

      // Indexed fields match, excluded password does NOT match.
      const byUser = await searchLocalDocuments({
        execSql,
        query: "alice@example.com",
        scope: { kind: "global" },
      });
      expect(byUser.rows.map((r) => r.localId)).toEqual(["doc-secret"]);

      const byPassword = await searchLocalDocuments({
        execSql,
        query: "SuperSecretPassword999",
        scope: { kind: "global" },
      });
      expect(byPassword.rows).toEqual([]);

      // Transactional commit updates the search index and removes stale terms.
      const existingSecretRecord = await sqlDocumentsPersistence.loadDocument(
        execSql,
        "doc-secret",
      );
      if (!existingSecretRecord) {
        throw new Error("Expected persisted doc-secret record");
      }
      await sqlDocumentsPersistence.commitDocumentMutation(
        execSql,
        {
          acceptedPendingUpdateIds: [],
          document: {
            ...existingSecretRecord,
            text: "Updated Bank Login",
            title: "Updated Bank Login",
          },
          expectedRecord: existingSecretRecord,
          searchProjection: {
            attachmentText: "",
            bodyText: "",
            structuredText: "bob@example.com",
            title: "Updated Bank Login",
          },
          settleAcceptedPendingOnConflict: false,
          updatedAt: "2026-01-06T00:00:00.000Z",
        },
        async () => undefined,
      );
      expect(
        (
          await searchLocalDocuments({
            execSql,
            query: "alice@example.com",
            scope: { kind: "global" },
          })
        ).rows,
      ).toEqual([]);
      expect(
        (
          await searchLocalDocuments({
            execSql,
            query: "bob@example.com",
            scope: { kind: "global" },
          })
        ).rows.map((r) => r.localId),
      ).toEqual(["doc-secret"]);

      // Delete removes document from both FTS5 tables cleanly.
      await sqlDocumentsPersistence.deleteDocument(
        execSql,
        "doc-secret",
        async () => undefined,
      );
      expect(
        (
          await searchLocalDocuments({
            execSql,
            query: "bob@example.com",
            scope: { kind: "global" },
          })
        ).rows,
      ).toEqual([]);

      // Also verify index version is recorded on create and discard removes search entry.
      const discardDoc = await createNoteDoc({
        body: "Ephemeral discard test content",
        title: "Discard Me",
      });
      try {
        await createPersistedDocument({
          containerId: "folder-1",
          doc: discardDoc,
          documentId: "remote-discard-1",
          execSql,
          localId: "doc-discard",
          title: "Discard Me",
          updatedAt: "2026-01-07T00:00:00.000Z",
        });
      } finally {
        discardDoc.free();
      }
      const versionRows = await execSql(
        "SELECT index_version FROM document_search_content WHERE local_id = ?",
        ["doc-discard"],
      );
      expect(versionRows).toEqual([
        { index_version: DOCUMENT_SEARCH_INDEX_VERSION },
      ]);

      await sqlDocumentsPersistence.discardDocumentToShell?.(
        execSql,
        "doc-discard",
        "remote-discard-1",
        customProjectors,
      );
      expect(
        (
          await searchLocalDocuments({
            execSql,
            query: "Ephemeral",
            scope: { kind: "global" },
          })
        ).rows,
      ).toEqual([]);

      await assertFtsIntegrity(execSql);
    } finally {
      close();
    }
  });

  test("preserves FTS5 integrity and search results across SQLite VACUUM", async () => {
    const { close, execSql } = await createTestExecSql("search-vacuum");
    try {
      await ensureSearchTestSchemas(execSql);
      await ensureDocumentSearchSchema(execSql);
      await saveTestContainer({
        execSql,
        id: "folder-1",
        name: "Notes",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      });

      for (const [localId, title, body] of [
        ["doc-1", "First Note", "Remove me to create a rowid gap"],
        ["doc-2", "Second Note", "Keep serial ZX994411 after vacuum"],
      ] as const) {
        const doc = await createNoteDoc({ body, title });
        try {
          await createPersistedDocument({
            containerId: "folder-1",
            doc,
            execSql,
            localId,
            title,
            updatedAt: "2026-01-05T00:00:00.000Z",
          });
        } finally {
          doc.free();
        }
      }

      await sqlDocumentsPersistence.deleteDocument(
        execSql,
        "doc-1",
        async () => undefined,
      );
      await execSql("VACUUM");
      await assertFtsIntegrity(execSql);

      const wordHit = await searchLocalDocuments({
        execSql,
        query: "Second",
        scope: { kind: "global" },
      });
      expect(wordHit.rows.map((r) => r.localId)).toEqual(["doc-2"]);

      const trigramHit = await searchLocalDocuments({
        execSql,
        query: "994411",
        scope: { kind: "global" },
      });
      expect(trigramHit.rows.map((r) => r.localId)).toEqual(["doc-2"]);
    } finally {
      close();
    }
  });

  test("single-flights backfill, honors AbortSignal across callers, and does not overwrite concurrent saves", async () => {
    const { close, execSql } = await createTestExecSql(
      "search-backfill-concurrency",
    );
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "folder-1",
        name: "Notes",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      });

      for (const [localId, title] of [
        ["doc-a", "Alpha Concurrent"],
        ["doc-b", "Beta Concurrent"],
      ] as const) {
        const doc = await createNoteDoc({
          body: `Original body for ${localId}`,
          title,
        });
        try {
          await createPersistedDocument({
            containerId: "folder-1",
            doc,
            execSql,
            localId,
            projectSearch: false,
            title,
            updatedAt: "2026-01-05T00:00:00.000Z",
          });
        } finally {
          doc.free();
        }
      }

      // A pre-aborted lone caller stops immediately before indexing or emitting progress.
      const preAborted = new AbortController();
      preAborted.abort();
      const preAbortedProgress: Array<{
        indexedCount: number;
        totalCount: number;
      }> = [];
      const abortedStatus = await backfillDocumentSearchIndex(execSql, {
        onProgress: (progress) => preAbortedProgress.push(progress),
        signal: preAborted.signal,
      });
      expect(abortedStatus.aborted).toBe(true);
      expect(abortedStatus.indexedThisRun).toBe(0);
      expect(preAbortedProgress).toEqual([]);

      // Two concurrent callers share one single-flight run; aborting only one
      // lets the active caller complete cleanly, and a pre-aborted caller
      // joining the active run returns aborted: true immediately with 0 progress.
      const caller1Abort = new AbortController();
      const caller2Abort = new AbortController();
      const latePreAborted = new AbortController();
      latePreAborted.abort();
      const lateAbortedProgress: Array<{
        indexedCount: number;
        totalCount: number;
      }> = [];
      const run1 = backfillDocumentSearchIndex(execSql, {
        signal: caller1Abort.signal,
      });
      const run2 = backfillDocumentSearchIndex(execSql, {
        signal: caller2Abort.signal,
      });
      const runNullSignal = backfillDocumentSearchIndex(execSql);
      const runLatePreAborted = backfillDocumentSearchIndex(execSql, {
        onProgress: (progress) => lateAbortedProgress.push(progress),
        signal: latePreAborted.signal,
      });
      caller1Abort.abort();
      const [status1, status2, statusNull, statusLateAborted] =
        await Promise.all([run1, run2, runNullSignal, runLatePreAborted]);
      expect(status1).toEqual(status2);
      expect(statusNull).toEqual(status2);
      expect(status1.aborted).toBe(false);
      expect(status1.indexedCount).toBe(2);
      expect(statusLateAborted.aborted).toBe(true);
      expect(lateAbortedProgress).toEqual([]);

      // A non-aborted caller arriving right as an active run aborts retries
      // cleanly and completes indexing instead of inheriting aborted: true.
      const docD = await createNoteDoc({
        body: "Retry after abort body",
        title: "Delta Retry",
      });
      try {
        await createPersistedDocument({
          containerId: "folder-1",
          doc: docD,
          execSql,
          localId: "doc-d",
          projectSearch: false,
          title: "Delta Retry",
          updatedAt: "2026-01-06T00:00:00.000Z",
        });
      } finally {
        docD.free();
      }
      const abortingCaller = new AbortController();
      const abortingRun = backfillDocumentSearchIndex(execSql, {
        signal: abortingCaller.signal,
      });
      abortingCaller.abort();
      const freshRun = backfillDocumentSearchIndex(execSql);
      const [, freshStatus] = await Promise.all([abortingRun, freshRun]);
      expect(freshStatus.aborted).toBe(false);
      expect(freshStatus.indexedCount).toBe(3);

      // A document already at current index_version via authoritative save is
      // never overwritten by backfill.
      const docC = await createNoteDoc({
        body: "Stale snapshot text",
        title: "Gamma Note",
      });
      try {
        await createPersistedDocument({
          containerId: "folder-1",
          doc: docC,
          execSql,
          localId: "doc-c",
          projectSearch: false,
          title: "Gamma Note",
          updatedAt: "2026-01-06T00:00:00.000Z",
        });
      } finally {
        docC.free();
      }
      const existingC = await sqlDocumentsPersistence.loadDocument(
        execSql,
        "doc-c",
      );
      if (!existingC) {
        throw new Error("Expected doc-c");
      }
      await sqlDocumentsPersistence.commitDocumentMutation(
        execSql,
        {
          acceptedPendingUpdateIds: [],
          document: existingC,
          expectedRecord: existingC,
          searchProjection: {
            attachmentText: "",
            bodyText: "Authoritative fresh text",
            structuredText: "",
            title: "Gamma Note",
          },
          settleAcceptedPendingOnConflict: false,
          updatedAt: "2026-01-07T00:00:00.000Z",
        },
        async () => undefined,
      );

      const postSaveBackfill = await backfillDocumentSearchIndex(execSql);
      expect(postSaveBackfill.indexedThisRun).toBe(0);

      // Even on an already-indexed database, a pre-aborted caller returns
      // aborted: true without emitting progress.
      const alreadyIndexedAbort = new AbortController();
      alreadyIndexedAbort.abort();
      const alreadyIndexedProgress: Array<{
        indexedCount: number;
        totalCount: number;
      }> = [];
      const alreadyIndexedStatus = await backfillDocumentSearchIndex(execSql, {
        onProgress: (progress) => alreadyIndexedProgress.push(progress),
        signal: alreadyIndexedAbort.signal,
      });
      expect(alreadyIndexedStatus.aborted).toBe(true);
      expect(alreadyIndexedProgress).toEqual([]);
      expect(
        (
          await searchLocalDocuments({
            execSql,
            query: "Authoritative",
            scope: { kind: "global" },
          })
        ).rows.map((r) => r.localId),
      ).toEqual(["doc-c"]);
      expect(
        (
          await searchLocalDocuments({
            execSql,
            query: "Stale",
            scope: { kind: "global" },
          })
        ).rows,
      ).toEqual([]);
    } finally {
      close();
    }
  });
});
