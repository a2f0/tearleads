import { describe, expect, test } from "bun:test";
import { createEngineClient } from "@tearleads/client-sdk";
import type { EngineWasmCalendarItem } from "@tearleads/core/engine-wasm";
import { searchEngineCalendarItems } from "./engineCalendarSearch";
import { mapEngineCalendarItemFull } from "./engineSearchAndCalendar";
import {
  buildHighlightSegments,
  buildWindowedNotesSegments,
  tokenizeSearchQuery,
} from "./engineSearchText";

function makeCalendarItem(
  overrides: Partial<EngineWasmCalendarItem> & {
    readonly itemKey: string;
    readonly localId: string;
    readonly startDate: string;
    readonly title: string;
  },
): EngineWasmCalendarItem {
  return {
    allDay: false,
    calendarColor: null,
    canWrite: true,
    category: "event",
    containerId: "cal-container-1",
    documentId: "doc-cal-1",
    documentKind: "calendar",
    documentTitle: "Team Calendar",
    endDate: overrides.startDate,
    endTime: "10:00",
    exdates: [],
    location: "",
    notes: "",
    repeat: "",
    repeatInterval: 1,
    repeatRule: null,
    repeatUntil: null,
    rowId: null,
    startTime: "09:00",
    timeZone: "UTC",
    updatedAt: "2026-04-01T00:00:00Z",
    ...overrides,
  };
}

describe("engineCalendarSearch and engineSearchText", () => {
  test("deduplicates recurring occurrences, folds accents, and ranks word matches before substring matches", async () => {
    const items: EngineWasmCalendarItem[] = [
      // Recurring series returned as multiple occurrences -> must collapse to 1 earliest row.
      makeCalendarItem({
        itemKey: "event:standup#2026-04-15",
        localId: "cal-1",
        repeat: "weekdays",
        rowId: "row-standup",
        startDate: "2026-04-15",
        title: "Café Standup",
      }),
      makeCalendarItem({
        itemKey: "event:standup#2026-04-08",
        localId: "cal-1",
        repeat: "weekdays",
        rowId: "row-standup",
        startDate: "2026-04-08",
        title: "Café Standup",
      }),
      // Mid-word substring hit ("decaféinated" contains "cafe" mid-word -> trigram).
      makeCalendarItem({
        itemKey: "event:decaf",
        localId: "cal-1",
        rowId: "row-decaf",
        startDate: "2026-04-01",
        title: "Decaféinated Tasting",
      }),
      // Word hit in notes only -> ranks behind title word hit.
      makeCalendarItem({
        itemKey: "event:notes-only",
        localId: "cal-1",
        notes: "Bring beans\nfor   the   Cafe\u0301 briefing",
        rowId: "row-notes",
        startDate: "2026-04-02",
        title: "Morning Planning",
      }),
    ];

    const client = createEngineClient({
      async close() {},
      async execute(command) {
        if (command.method === "queryCalendarDetailed") {
          return {
            kind: "calendarDetailed",
            result: {
              items,
              sources: [],
              unhydratedDocumentCount: 1,
            },
          };
        }
        return { kind: "closed" };
      },
      subscribePushEvents() {
        return () => undefined;
      },
    });

    try {
      const result = await searchEngineCalendarItems(client, {
        categories: ["event"],
        currentOrganizationId: "org-1",
        documentKinds: ["calendar"],
        excludedSourceLocalIds: [],
        limit: 10,
        query: "cafe",
        scope: { includeTrash: false, kind: "global" },
        visibleSystemSlots: [],
      });

      expect(result.totalCount).toBe(3);
      expect(result.unhydratedDocumentCount).toBe(1);
      expect(result.items.map((item) => item.rowId)).toEqual([
        "row-standup",
        "row-notes",
        "row-decaf",
      ]);

      const [standup, notesHit, decaf] = result.items;
      // Earliest occurrence preserved & weekdays recurrence preserved.
      expect(standup?.startDate).toBe("2026-04-08");
      expect(standup?.repeat).toBe("weekdays");
      expect(standup?.matchSource).toBe("word");
      expect(standup?.titleSegments).toEqual([
        { highlighted: true, text: "Café" },
        { highlighted: false, text: " Standup" },
      ]);

      // NFD combining accent highlighted without splitting combining mark,
      // and multiline whitespace collapsed.
      expect(notesHit?.matchSource).toBe("word");
      expect(notesHit?.notesSnippet).toEqual([
        { highlighted: false, text: "Bring beans for the " },
        { highlighted: true, text: "Cafe\u0301" },
        { highlighted: false, text: " briefing" },
      ]);

      // Mid-word substring classified as trigram and ranked after word hits.
      expect(decaf?.matchSource).toBe("trigram");

      // Offset + limit paging preserves totalCount.
      const paged = await searchEngineCalendarItems(client, {
        categories: ["event"],
        currentOrganizationId: "org-1",
        documentKinds: ["calendar"],
        excludedSourceLocalIds: [],
        limit: 1,
        offset: 1,
        query: "cafe",
        scope: { includeTrash: false, kind: "global" },
        visibleSystemSlots: [],
      });
      expect(paged.totalCount).toBe(3);
      expect(paged.items.map((item) => item.rowId)).toEqual(["row-notes"]);
    } finally {
      await client.close();
    }
  });

  test("preserves weekdays recurrence and windows long notes with ellipsis", () => {
    const mapped = mapEngineCalendarItemFull(
      makeCalendarItem({
        itemKey: "event:wd",
        localId: "cal-wd",
        repeat: "weekdays",
        startDate: "2026-05-01",
        title: "Weekday Sync",
      }),
    );
    expect(mapped?.repeat).toBe("weekdays");

    const tokens = tokenizeSearchQuery("Éclair");
    expect(tokens).toEqual(["eclair"]);
    expect(buildHighlightSegments("Fresh eclair box", tokens)).toEqual([
      { highlighted: false, text: "Fresh " },
      { highlighted: true, text: "eclair" },
      { highlighted: false, text: " box" },
    ]);

    const longNotes = `${"x".repeat(120)} éclair ${"y".repeat(120)}`;
    const snippet = buildWindowedNotesSegments(longNotes, tokens);
    expect(snippet?.[0]?.text).toBe("…");
    expect(snippet?.[snippet.length - 1]?.text).toBe("…");
    expect(snippet?.some((s) => s.highlighted && s.text === "éclair")).toBe(
      true,
    );
  });
});
