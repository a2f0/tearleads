import { describe, expect, test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  createDocument,
  encodeVersionVector,
  exportUpdatesSince,
} from "@tearleads/loro";
import { createTestExecSql } from "@tearleads/test-utils";
import {
  initializeStoredDocumentKind,
  writeStoredDocumentFields,
} from "../../../data/documents/documentKinds";
import { replaceDocumentRowFields } from "../../../data/documents/documentRowList";
import { sqlDocumentsPersistence } from "../../../data/persistence/documents/documentsPersistence";
import {
  DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE,
  DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE,
} from "../../../data/sqlite/schema/documentCalendarSchema";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { backfillDocumentCalendarIndex } from "../../documents/calendar/documentCalendarBackfill";
import { saveTestContainer } from "../documentQueries/documentQueries.testFixtures";
import {
  createPersistedDocument,
  ensureSearchTestSchemas,
} from "../search/searchDocuments.testFixtures";
import {
  CALENDAR_TEST_PROJECTORS,
  createCalendarTestDoc,
} from "./queryCalendar.testFixtures";
import { searchLocalCalendarItems } from "./searchCalendar";

const TEST_PROJECTORS = CALENDAR_TEST_PROJECTORS.map((def) =>
  def.kind === "contact"
    ? {
        ...def,
        project: ({
          structuredFields,
        }: {
          readonly structuredFields: Readonly<Record<string, unknown>>;
        }) => {
          const { birthday, name: rawName } = structuredFields;
          const name = typeof rawName === "string" ? rawName.trim() : "";
          return {
            fieldValidationIssues: [],
            structuredFields: {
              birthday: typeof birthday === "string" ? birthday : "",
              name,
            },
            title: name || "Untitled contact",
          };
        },
      }
    : def,
);

async function assertCalendarFtsIntegrity(execSql: ExecSql): Promise<void> {
  await execSql(
    `INSERT INTO "${DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE}"("${DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE}") VALUES('integrity-check')`,
  );
  await execSql(
    `INSERT INTO "${DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE}"("${DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE}") VALUES('integrity-check')`,
  );
}

describe("searchLocalCalendarItems filters and lifecycle", () => {
  test("enforces Trash, excludedSourceLocalIds without dropping overlays, categories, mutations, deletes, and unhydrated docs", async () => {
    const { close, execSql } = await createTestExecSql(
      "calendar-search-filters-and-lifecycle",
    );
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "root-personal",
        name: "Personal",
        organizationId: "org-personal",
        parentId: null,
        timestamp: "2026-06-01T00:00:00.000Z",
      });
      await saveTestContainer({
        execSql,
        id: "trash-personal",
        name: "Trash",
        organizationId: "org-personal",
        parentId: null,
        timestamp: "2026-06-01T00:00:00.000Z",
      });

      const workCal = await createCalendarTestDoc({
        calendarName: "Work",
        color: "blue",
        events: [
          {
            id: "evt-work",
            fields: {
              allDay: "true",
              startDate: "2026-09-01",
              title: "Canada Summit",
            },
          },
        ],
      });
      const hiddenCal = await createCalendarTestDoc({
        calendarName: "Hidden Cal",
        color: "green",
        events: [
          {
            id: "evt-hidden",
            fields: {
              allDay: "true",
              startDate: "2026-09-02",
              title: "Canada Offsite",
            },
          },
        ],
      });
      const trashedCal = await createCalendarTestDoc({
        calendarName: "Trashed Cal",
        color: "red",
        events: [
          {
            id: "evt-trashed",
            fields: {
              allDay: "true",
              startDate: "2026-09-03",
              title: "Canada Trash Event",
            },
          },
        ],
      });

      const passportDoc = await createDocument("passport-canada");
      initializeStoredDocumentKind(
        passportDoc,
        "passport",
        CALENDAR_TEST_PROJECTORS,
      );
      writeStoredDocumentFields(
        passportDoc,
        "passport",
        { expirationDate: "2028-04-15", issuingCountry: "Canada" },
        CALENDAR_TEST_PROJECTORS,
      );
      passportDoc.commit();

      const contactDoc = await createDocument("contact-canada");
      initializeStoredDocumentKind(contactDoc, "contact", TEST_PROJECTORS);
      writeStoredDocumentFields(
        contactDoc,
        "contact",
        { birthday: "1992-05-20", name: "Canada Friend" },
        TEST_PROJECTORS,
      );
      contactDoc.commit();

      await createPersistedDocument({
        containerId: "root-personal",
        doc: workCal,
        documentKind: "calendar",
        execSql,
        localId: "cal-work",
        projectSearch: false,
        title: "Work",
        updatedAt: "2026-06-01T00:00:00.000Z",
      });
      await createPersistedDocument({
        containerId: "root-personal",
        doc: hiddenCal,
        documentKind: "calendar",
        execSql,
        localId: "cal-hidden",
        projectSearch: false,
        title: "Hidden Cal",
        updatedAt: "2026-06-01T00:00:00.000Z",
      });
      await createPersistedDocument({
        containerId: "trash-personal",
        doc: trashedCal,
        documentKind: "calendar",
        execSql,
        localId: "cal-trashed",
        projectSearch: false,
        title: "Trashed Cal",
        updatedAt: "2026-06-01T00:00:00.000Z",
      });
      await createPersistedDocument({
        containerId: "root-personal",
        doc: passportDoc,
        documentKind: "passport",
        execSql,
        localId: "doc-passport",
        projectSearch: false,
        title: "Canada Passport",
        updatedAt: "2026-06-01T00:00:00.000Z",
      });
      await createPersistedDocument({
        containerId: "root-personal",
        doc: contactDoc,
        documentKind: "contact",
        execSql,
        localId: "doc-contact",
        projectSearch: false,
        title: "Canada Friend",
        updatedAt: "2026-06-01T00:00:00.000Z",
      });

      // Add an unhydrated calendar shell in root-personal.
      await execSql(
        `INSERT INTO documents (app_kind, local_id, document_id, snapshot_end_version, updated_at)
         VALUES ('documents', 'cal-unhydrated', 'remote-unhydrated', '', '2026-06-01T00:00:00.000Z')`,
      );
      await execSql(
        `INSERT INTO document_projection (local_id, document_id, container_id, document_kind, title, updated_at)
         VALUES ('cal-unhydrated', 'remote-unhydrated', 'root-personal', 'calendar', 'Canada Unhydrated', '2026-06-01T00:00:00.000Z')`,
      );

      await backfillDocumentCalendarIndex(execSql, {
        documentProjectors: TEST_PROJECTORS,
      });
      await assertCalendarFtsIntegrity(execSql);

      // Global search excluding Trash finds Work, Hidden, Passport expiration, and Contact birthday,
      // and reports the 1 unhydrated calendar document.
      const allVisible = await searchLocalCalendarItems({
        documentKinds: ["calendar", "passport", "contact"],
        execSql,
        query: "Canada",
        scope: { kind: "global", trashContainerIds: ["trash-personal"] },
      });
      expect(allVisible.unhydratedDocumentCount).toBe(1);
      expect(allVisible.items.map((item) => item.localId).sort()).toEqual([
        "cal-hidden",
        "cal-work",
        "doc-contact",
        "doc-passport",
      ]);

      // excludedSourceLocalIds hides cal-hidden events WITHOUT dropping passport/contact overlays,
      // and respects LIMIT after SQL exclusion so hidden events do not consume LIMIT budget.
      const withHiddenExcluded = await searchLocalCalendarItems({
        documentKinds: ["calendar", "passport", "contact"],
        excludedSourceLocalIds: ["cal-hidden"],
        execSql,
        limit: 3,
        query: "Canada",
        scope: { kind: "global", trashContainerIds: ["trash-personal"] },
      });
      expect(withHiddenExcluded.totalCount).toBe(3);
      expect(
        withHiddenExcluded.items.map((item) => item.localId).sort(),
      ).toEqual(["cal-work", "doc-contact", "doc-passport"]);

      // Disabling expiration & birthday categories leaves only event items.
      const eventsOnly = await searchLocalCalendarItems({
        categories: ["event"],
        documentKinds: ["calendar", "passport", "contact"],
        excludedSourceLocalIds: ["cal-hidden"],
        execSql,
        query: "Canada",
        scope: { kind: "global", trashContainerIds: ["trash-personal"] },
      });
      expect(eventsOnly.items.map((item) => item.localId)).toEqual([
        "cal-work",
      ]);

      // Restricting by sourceLocalIds narrows matches to those exact sources.
      const bySource = await searchLocalCalendarItems({
        documentKinds: ["calendar", "passport", "contact"],
        execSql,
        query: "Canada",
        scope: { kind: "global", trashContainerIds: ["trash-personal"] },
        sourceLocalIds: ["doc-passport"],
      });
      expect(bySource.items.map((item) => item.localId)).toEqual([
        "doc-passport",
      ]);

      // Empty categories or empty sourceLocalIds returns empty immediately.
      const emptyCategories = await searchLocalCalendarItems({
        categories: [],
        execSql,
        query: "Canada",
        scope: { kind: "global", trashContainerIds: ["trash-personal"] },
      });
      expect(emptyCategories.items).toEqual([]);
      expect(emptyCategories.totalCount).toBe(0);

      const emptySources = await searchLocalCalendarItems({
        execSql,
        query: "Canada",
        scope: { kind: "global", trashContainerIds: ["trash-personal"] },
        sourceLocalIds: [],
      });
      expect(emptySources.items).toEqual([]);
      expect(emptySources.totalCount).toBe(0);

      // Updating a calendar document updates FTS entries cleanly (old terms gone, new terms found).
      const existingWork = await sqlDocumentsPersistence.loadDocument(
        execSql,
        "cal-work",
      );
      if (!existingWork) {
        throw new Error("Expected persisted cal-work record");
      }
      const beforeEdit = encodeVersionVector(workCal);
      replaceDocumentRowFields(
        workCal,
        "evt-work",
        {
          allDay: "true",
          startDate: "2026-09-01",
          title: "Tokyo Summit",
        },
        { at: "2026-06-02T00:00:00.000Z", userId: "user-1" },
      );
      workCal.commit();
      const editUpdate = bytesToBase64(exportUpdatesSince(workCal, beforeEdit));
      await sqlDocumentsPersistence.commitDocumentMutation(
        execSql,
        {
          acceptedPendingUpdateIds: [],
          document: {
            ...existingWork,
            snapshotEndVersion: encodeVersionVector(workCal),
          },
          expectedRecord: existingWork,
          historyUpdateOrigin: "local",
          historyUpdates: [editUpdate],
          settleAcceptedPendingOnConflict: false,
          updatedAt: "2026-06-02T00:00:00.000Z",
        },
        async () => undefined,
      );
      await backfillDocumentCalendarIndex(execSql, {
        documentProjectors: TEST_PROJECTORS,
      });
      await assertCalendarFtsIntegrity(execSql);

      const afterUpdateOld = await searchLocalCalendarItems({
        categories: ["event"],
        excludedSourceLocalIds: ["cal-hidden"],
        execSql,
        query: "Canada",
        scope: { kind: "global", trashContainerIds: ["trash-personal"] },
      });
      expect(afterUpdateOld.items).toEqual([]);

      const afterUpdateNew = await searchLocalCalendarItems({
        categories: ["event"],
        excludedSourceLocalIds: ["cal-hidden"],
        execSql,
        query: "Tokyo",
        scope: { kind: "global", trashContainerIds: ["trash-personal"] },
      });
      expect(afterUpdateNew.items.map((item) => item.title)).toEqual([
        "Tokyo Summit",
      ]);

      // Deleting a calendar document removes its FTS entries cleanly.
      await sqlDocumentsPersistence.deleteDocument(
        execSql,
        "cal-work",
        async () => undefined,
      );
      await assertCalendarFtsIntegrity(execSql);

      const afterDelete = await searchLocalCalendarItems({
        execSql,
        query: "Tokyo",
        scope: { kind: "global", trashContainerIds: ["trash-personal"] },
      });
      expect(afterDelete.items).toEqual([]);
    } finally {
      close();
    }
  });
});
