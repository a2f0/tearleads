import { describe, expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  extractDefaultDocumentSearchProjection,
  normalizeDocumentSearchText,
} from "../../../data/documents/documentSearchProjection";
import { ENV_FILE_DOCUMENT_KIND } from "../../../data/documents/envFile";
import { saveTestContainer } from "../documentQueries/documentQueries.testFixtures";
import { searchLocalDocuments } from "./searchDocuments";
import {
  assertFtsIntegrity,
  createNoteDoc,
  createPersistedDocument,
  ensureSearchTestSchemas,
  expectDocumentRow,
  searchRowId,
} from "./searchDocuments.testFixtures";

describe("searchLocalDocuments filters, sorting, pagination, attachments, and Unicode short terms", () => {
  test("searches real attachment names, filters by documentKinds, paginates, sorts, and folds non-ASCII short terms", async () => {
    const { close, execSql } = await createTestExecSql(
      "search-filters-sorts-pagination",
    );
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "folder-1",
        name: "Projects",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      });

      const docAlpha = await createNoteDoc({
        attachmentNames: ["quarterly_invoice_88421.pdf"],
        body: "Über vehicle serial 1HGCM82633A984210",
        title: "Alpha Project",
      });
      const docBeta = await createNoteDoc({
        body: "Project planning overview",
        title: "Beta Project",
      });
      const docGamma = await createNoteDoc({
        body: "Project vendor profile",
        title: "Gamma Project",
      });
      try {
        await createPersistedDocument({
          containerId: "folder-1",
          doc: docAlpha,
          documentKind: "note",
          execSql,
          localId: "doc-alpha",
          title: "Alpha Project",
          updatedAt: "2026-01-01T00:00:00.000Z",
        });
        await createPersistedDocument({
          containerId: "folder-1",
          doc: docBeta,
          documentKind: "note",
          execSql,
          localId: "doc-beta",
          title: "Beta Project",
          updatedAt: "2026-01-03T00:00:00.000Z",
        });
        await createPersistedDocument({
          containerId: "folder-1",
          doc: docGamma,
          documentKind: "contact",
          execSql,
          localId: "doc-gamma",
          title: "Gamma Project",
          updatedAt: "2026-01-02T00:00:00.000Z",
        });
      } finally {
        docAlpha.free();
        docBeta.free();
        docGamma.free();
      }

      // Attachment filename substring search finds the doc and highlights attachment snippet.
      const attachmentHit = await searchLocalDocuments({
        execSql,
        query: "invoice_88421",
        scope: { kind: "global" },
      });
      expect(attachmentHit.rows.map(searchRowId)).toEqual(["doc-alpha"]);
      expect(expectDocumentRow(attachmentHit.rows[0]).snippet?.field).toBe(
        "attachment",
      );

      // Mixed non-ASCII 1-char short term + trigram substring folds Unicode diacritics cleanly.
      const unicodeMixedHit = await searchLocalDocuments({
        execSql,
        query: "ü 98421",
        scope: { kind: "global" },
      });
      expect(unicodeMixedHit.rows.map(searchRowId)).toEqual(["doc-alpha"]);

      // documentKinds filter restricts results to requested kinds (excluding folders).
      const contactOnly = await searchLocalDocuments({
        documentKinds: ["contact"],
        execSql,
        query: "Project",
        scope: { kind: "global" },
      });
      expect(contactOnly.rows.map(searchRowId)).toEqual(["doc-gamma"]);
      expect(contactOnly.totalCount).toBe(1);

      // itemKinds filter restricts results to folders only or documents only.
      const foldersOnly = await searchLocalDocuments({
        execSql,
        itemKinds: ["container"],
        query: "Project",
        scope: { kind: "global" },
      });
      expect(foldersOnly.rows.map(searchRowId)).toEqual(["folder-1"]);
      expect(foldersOnly.totalCount).toBe(1);

      const documentsOnly = await searchLocalDocuments({
        execSql,
        itemKinds: ["document"],
        query: "Project",
        scope: { kind: "global" },
        sort: { direction: "desc", key: "name" },
      });
      expect(documentsOnly.rows.map(searchRowId)).toEqual([
        "doc-gamma",
        "doc-beta",
        "doc-alpha",
      ]);

      // Sort by name descending and paginate with limit/offset across folders and documents.
      const page1 = await searchLocalDocuments({
        execSql,
        limit: 2,
        offset: 0,
        query: "Project",
        scope: { kind: "global" },
        sort: { direction: "desc", key: "name" },
      });
      expect(page1.totalCount).toBe(4);
      expect(page1.rows.map(searchRowId)).toEqual(["folder-1", "doc-gamma"]);

      const page2 = await searchLocalDocuments({
        execSql,
        limit: 2,
        offset: 2,
        query: "Project",
        scope: { kind: "global" },
        sort: { direction: "desc", key: "name" },
      });
      expect(page2.totalCount).toBe(4);
      expect(page2.rows.map(searchRowId)).toEqual(["doc-beta", "doc-alpha"]);

      // Sort by modified descending.
      const byModified = await searchLocalDocuments({
        execSql,
        query: "Project",
        scope: { kind: "global" },
        sort: { direction: "desc", key: "modified" },
      });
      expect(byModified.rows.map(searchRowId)).toEqual([
        "doc-beta",
        "doc-gamma",
        "doc-alpha",
        "folder-1",
      ]);

      // Sort by type ascending ("contact" before "folder" before "note").
      const byType = await searchLocalDocuments({
        execSql,
        query: "Project",
        scope: { kind: "global" },
        sort: { direction: "asc", key: "type" },
      });
      expect(byType.rows.map(searchRowId)).toEqual([
        "doc-gamma",
        "folder-1",
        "doc-alpha",
        "doc-beta",
      ]);

      await assertFtsIntegrity(execSql);
    } finally {
      close();
    }
  });

  test("default SDK search extractor excludes sensitive env_file, passcode, and credit_card fields for defense in depth", () => {
    const envProjection = extractDefaultDocumentSearchProjection({
      attachments: [],
      documentKind: ENV_FILE_DOCUMENT_KIND,
      rows: [
        {
          fields: {
            key: "STRIPE_WEBHOOK_KEY",
            value: "whsec_super_secret_token",
          },
          id: "row-1",
        },
      ],
      structuredFields: { fileName: ".env.production" },
      text: "",
      title: ".env.production",
    });
    expect(envProjection.structuredText).toContain("STRIPE_WEBHOOK_KEY");
    expect(envProjection.structuredText).not.toContain(
      "whsec_super_secret_token",
    );

    const passcodeProjection = extractDefaultDocumentSearchProjection({
      attachments: [],
      documentKind: "passcode",
      rows: [
        {
          fields: {
            name: "Recovery PIN",
            protected: "true",
            value: "987654321",
          },
          id: "row-1",
        },
        {
          fields: {
            name: "Hint",
            protected: "",
            value: "First car",
          },
          id: "row-2",
        },
      ],
      structuredFields: {
        otp: "otpauth://totp/secret",
        password: "MyMasterPassword!",
        username: "alice@example.com",
      },
      text: "",
      title: "Vault Login",
    });
    expect(passcodeProjection.structuredText).toContain("alice@example.com");
    expect(passcodeProjection.structuredText).toContain("First car");
    expect(passcodeProjection.structuredText).not.toContain(
      "MyMasterPassword!",
    );
    expect(passcodeProjection.structuredText).not.toContain("otpauth://totp");
    expect(passcodeProjection.structuredText).not.toContain("987654321");
    expect(passcodeProjection.structuredText).not.toContain("true");
  });

  test("normalizes and caps large multi-chunk text without splitting surrogate pairs", () => {
    const spaces = " ".repeat(10_000);
    const large = `${spaces}alpha\u0007\n\tbeta${" ".repeat(9_000)}gamma ${"x".repeat(200_000)}`;
    const normalized = normalizeDocumentSearchText(large, 64);
    expect(normalized.startsWith("alpha beta gamma ")).toBe(true);
    expect(normalized.length).toBeLessThanOrEqual(64);

    // Surrogate pair right at the cap boundary must not leave an unpaired surrogate.
    const withEmoji = "abcd🎉efgh";
    expect(normalizeDocumentSearchText(withEmoji, 5)).toBe("abcd");
    expect(normalizeDocumentSearchText(withEmoji, 6)).toBe("abcd🎉");
  });

  test("excludes hidden built-in system containers and terminates safely on container parent cycles", async () => {
    const { close, execSql } = await createTestExecSql(
      "search-system-slots-and-cycles",
    );
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "root",
        name: "Home",
        organizationId: "org-1",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "contacts-folder",
        name: "Contacts",
        organizationId: "org-1",
        parentId: "root",
        systemSlot: "contacts-slot",
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "roster-folder",
        name: "Roster Profiles",
        organizationId: "org-1",
        parentId: "root",
        systemSlot: "roster-profiles-slot",
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "roster-child",
        name: "Roster Nested",
        organizationId: "org-1",
        parentId: "roster-folder",
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "trash-folder",
        name: "Trash",
        organizationId: "org-1",
        parentId: "root",
        systemSlot: "trash-slot",
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "cycle-a",
        name: "Cycle A",
        organizationId: "org-1",
        parentId: "root",
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "cycle-b",
        name: "Cycle B",
        organizationId: "org-1",
        parentId: "cycle-a",
        timestamp: "2026-01-01T00:00:00.000Z",
      });
      // Introduce a parent cycle directly in SQLite to verify UNION terminates.
      await execSql("UPDATE containers SET parent_id = ? WHERE id = ?", [
        "cycle-b",
        "cycle-a",
      ]);

      for (const [localId, containerId, title] of [
        ["doc-contact", "contacts-folder", "Alice Directory"],
        ["doc-roster", "roster-folder", "Alice Roster Profile"],
        ["doc-roster-child", "roster-child", "Alice Nested Roster"],
        ["doc-trash", "trash-folder", "Alice Trashed Note"],
        ["doc-cycle", "cycle-b", "Alice Cycle Note"],
      ] as const) {
        const doc = await createNoteDoc({ title });
        try {
          await createPersistedDocument({
            containerId,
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

      // Global search hides Roster Profiles and includes visible Contacts slot.
      const globalResult = await searchLocalDocuments({
        execSql,
        query: "Alice",
        scope: { kind: "global", trashContainerIds: ["trash-folder"] },
        visibleSystemSlots: ["contacts-slot", "trash-slot"],
      });
      expect(globalResult.rows.map(searchRowId)).toEqual(["doc-contact"]);

      // Direct folder search against a hidden system container or its subfolder returns nothing.
      const directHidden = await searchLocalDocuments({
        execSql,
        query: "Alice",
        scope: {
          containerId: "roster-folder",
          includeSubfolders: false,
          kind: "folder",
        },
        visibleSystemSlots: ["contacts-slot", "trash-slot"],
      });
      expect(directHidden.rows).toEqual([]);

      const directHiddenSubfolder = await searchLocalDocuments({
        execSql,
        query: "Alice",
        scope: {
          containerId: "roster-child",
          includeSubfolders: false,
          kind: "folder",
        },
        visibleSystemSlots: ["contacts-slot", "trash-slot"],
      });
      expect(directHiddenSubfolder.rows).toEqual([]);

      // Recursive folder search from root excludes both hidden system slots and Trash.
      const rootResult = await searchLocalDocuments({
        execSql,
        query: "Alice",
        scope: {
          containerId: "root",
          includeSubfolders: true,
          kind: "folder",
          trashContainerIds: ["trash-folder"],
        },
        visibleSystemSlots: ["contacts-slot", "trash-slot"],
      });
      expect(rootResult.rows.map(searchRowId)).toEqual(["doc-contact"]);

      // Explicitly searching Trash itself still returns documents in Trash.
      const directTrash = await searchLocalDocuments({
        execSql,
        query: "Alice",
        scope: {
          containerId: "trash-folder",
          includeSubfolders: true,
          kind: "folder",
          trashContainerIds: ["trash-folder"],
        },
        visibleSystemSlots: ["contacts-slot", "trash-slot"],
      });
      expect(directTrash.rows.map(searchRowId)).toEqual(["doc-trash"]);

      // Folder search rooted inside a parent cycle terminates cleanly.
      const cycleResult = await searchLocalDocuments({
        execSql,
        query: "Alice",
        scope: {
          containerId: "cycle-a",
          includeSubfolders: true,
          kind: "folder",
        },
      });
      expect(cycleResult.rows.map(searchRowId)).toEqual(["doc-cycle"]);
    } finally {
      close();
    }
  });
});
