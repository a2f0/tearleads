import { describe, expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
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

async function assertCalendarFtsIntegrity(execSql: ExecSql): Promise<void> {
  await execSql(
    `INSERT INTO "${DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE}"("${DOCUMENT_CALENDAR_ITEMS_FTS_WORD_TABLE}") VALUES('integrity-check')`,
  );
  await execSql(
    `INSERT INTO "${DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE}"("${DOCUMENT_CALENDAR_ITEMS_FTS_TRIGRAM_TABLE}") VALUES('integrity-check')`,
  );
}

describe("searchLocalCalendarItems", () => {
  test("matches word, prefix, trigram, multi-term cross-field AND, diacritics, phrases, and safe operators with highlights and ranking", async () => {
    const { close, execSql } = await createTestExecSql(
      "calendar-search-hybrid",
    );
    try {
      await ensureSearchTestSchemas(execSql);
      await saveTestContainer({
        execSql,
        id: "root-personal",
        name: "Personal Root",
        organizationId: "org-personal",
        parentId: null,
        timestamp: "2026-06-01T00:00:00.000Z",
      });

      const longPrefix = "Prepare slides and confirm attendee roster. ".repeat(
        4,
      );
      const personalCal = await createCalendarTestDoc({
        calendarName: "Personal",
        color: "blue",
        events: [
          {
            id: "evt-title",
            fields: {
              allDay: "false",
              endDate: "2026-07-04",
              endTime: "09:00",
              location: "Riverside Park",
              notes: "Bring water bottle",
              startDate: "2026-07-04",
              startTime: "07:30",
              title: "Saturday Run",
            },
          },
          {
            id: "evt-location",
            fields: {
              allDay: "false",
              endDate: "2026-07-10",
              endTime: "11:00",
              location: "Saturday Run Club Hall",
              notes: "Check membership card",
              startDate: "2026-07-10",
              startTime: "10:00",
              title: "Orientation",
            },
          },
          {
            id: "evt-notes",
            fields: {
              allDay: "true",
              endDate: "2026-07-12",
              location: "Main Office",
              notes: `${longPrefix}Discuss Saturday Run logistics and Q3 confirmation code ZX994411.`,
              startDate: "2026-07-12",
              title: "Quarterly Planning",
            },
          },
          {
            id: "evt-diacritics",
            fields: {
              allDay: "false",
              endDate: "2026-08-03",
              endTime: "15:00",
              location: "Café de l'Été",
              notes: "Réunion d'équipe avec naïve résumé",
              startDate: "2026-08-03",
              startTime: "14:00",
              title: "Déjeuner Été",
            },
          },
        ],
      });

      await createPersistedDocument({
        containerId: "root-personal",
        doc: personalCal,
        documentKind: "calendar",
        execSql,
        localId: "cal-personal",
        projectSearch: false,
        title: "Personal",
        updatedAt: "2026-06-01T00:00:00.000Z",
      });

      await backfillDocumentCalendarIndex(execSql, {
        documentProjectors: CALENDAR_TEST_PROJECTORS,
      });
      await assertCalendarFtsIntegrity(execSql);

      // BM25 weights rank title > location > notes for the same query.
      const phraseHit = await searchLocalCalendarItems({
        execSql,
        query: '"Saturday Run"',
        scope: { kind: "global" },
      });
      expect(phraseHit.totalCount).toBe(3);
      expect(phraseHit.items.map((item) => item.rowId)).toEqual([
        "evt-title",
        "evt-location",
        "evt-notes",
      ]);
      expect(phraseHit.items.every((item) => item.matchSource === "word")).toBe(
        true,
      );

      // Title match has highlighted titleSegments and null notesSnippet.
      expect(
        phraseHit.items[0]?.titleSegments.some(
          (segment) => segment.highlighted && segment.text === "Saturday Run",
        ),
      ).toBe(true);
      expect(phraseHit.items[0]?.notesSnippet).toBeNull();

      // Location match has highlighted locationSegments.
      expect(
        phraseHit.items[1]?.locationSegments.some(
          (segment) => segment.highlighted && segment.text === "Saturday Run",
        ),
      ).toBe(true);

      // Notes match has windowed highlighted notesSnippet with ellipsis.
      const notesSnippet = phraseHit.items[2]?.notesSnippet;
      expect(notesSnippet).not.toBeNull();
      expect(notesSnippet?.[0]?.text).toBe("…");
      expect(
        notesSnippet?.some(
          (segment) => segment.highlighted && segment.text === "Saturday Run",
        ),
      ).toBe(true);

      // Multi-term cross-field AND: title ("Saturday") + location ("Riverside") + notes ("bottle").
      const crossField = await searchLocalCalendarItems({
        execSql,
        query: "Saturd Riverside bottle",
        scope: { kind: "global" },
      });
      expect(crossField.items.map((item) => item.rowId)).toEqual(["evt-title"]);

      // Trigram substring match inside a code token.
      const trigramOnly = await searchLocalCalendarItems({
        execSql,
        query: "994411",
        scope: { kind: "global" },
      });
      expect(trigramOnly.items.map((item) => item.rowId)).toEqual([
        "evt-notes",
      ]);
      expect(trigramOnly.items[0]?.matchSource).toBe("trigram");

      // Short term (2 chars) combined with >=3-char trigram substring term.
      const shortAndTrigram = await searchLocalCalendarItems({
        execSql,
        query: "Q3 994411",
        scope: { kind: "global" },
      });
      expect(shortAndTrigram.totalCount).toBe(1);
      expect(shortAndTrigram.items.map((item) => item.rowId)).toEqual([
        "evt-notes",
      ]);

      const shortMismatch = await searchLocalCalendarItems({
        execSql,
        query: "Q9 994411",
        scope: { kind: "global" },
      });
      expect(shortMismatch.totalCount).toBe(0);
      expect(shortMismatch.items).toEqual([]);

      // Unicode case and diacritic folding in both directions.
      const cafeAscii = await searchLocalCalendarItems({
        execSql,
        query: "cafe ete",
        scope: { kind: "global" },
      });
      expect(cafeAscii.items.map((item) => item.rowId)).toEqual([
        "evt-diacritics",
      ]);
      expect(
        cafeAscii.items[0]?.locationSegments.some(
          (segment) => segment.highlighted && segment.text === "Café",
        ),
      ).toBe(true);
      expect(
        cafeAscii.items[0]?.titleSegments.some(
          (segment) => segment.highlighted && segment.text === "Été",
        ),
      ).toBe(true);

      const cafeAccented = await searchLocalCalendarItems({
        execSql,
        query: "CAFÉ ÉTÉ",
        scope: { kind: "global" },
      });
      expect(cafeAccented.items.map((item) => item.rowId)).toEqual([
        "evt-diacritics",
      ]);

      // Safe handling of FTS5 operator characters without throwing syntax errors.
      for (const dangerousQuery of [
        '"unclosed',
        "***",
        "-title:Run",
        "AND OR NOT NEAR",
        "% _ : -",
        'title:"Run" OR notes:*',
      ]) {
        const res = await searchLocalCalendarItems({
          execSql,
          query: dangerousQuery,
          scope: { kind: "global" },
        });
        expect(Array.isArray(res.items)).toBe(true);
      }

      // Pagination preserves totalCount.
      const page1 = await searchLocalCalendarItems({
        execSql,
        limit: 1,
        offset: 0,
        query: "Saturday",
        scope: { kind: "global" },
      });
      expect(page1.totalCount).toBe(3);
      expect(page1.items.map((item) => item.rowId)).toEqual(["evt-title"]);

      const page2 = await searchLocalCalendarItems({
        execSql,
        limit: 1,
        offset: 1,
        query: "Saturday",
        scope: { kind: "global" },
      });
      expect(page2.totalCount).toBe(3);
      expect(page2.items.map((item) => item.rowId)).toEqual(["evt-location"]);

      // Empty query returns empty result cleanly.
      const empty = await searchLocalCalendarItems({
        execSql,
        query: "   ",
        scope: { kind: "global" },
      });
      expect(empty).toEqual({
        items: [],
        totalCount: 0,
        unhydratedDocumentCount: 0,
      });
    } finally {
      close();
    }
  });
});
