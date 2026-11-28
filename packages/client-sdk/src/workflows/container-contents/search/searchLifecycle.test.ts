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
});
