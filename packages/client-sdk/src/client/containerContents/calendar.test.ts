import { expect, test } from "bun:test";
import { createTestExecSql } from "@tearleads/test-utils";
import { createDocumentProjectorRegistry } from "../../data/documents/documentKinds";
import { Tearleads } from "../../Tearleads";
import {
  CALENDAR_TEST_PROJECTORS,
  createCalendarTestDoc,
} from "../../workflows/container-contents/calendar/queryCalendar.testFixtures";
import { saveTestContainer } from "../../workflows/container-contents/documentQueries/documentQueries.testFixtures";
import {
  createPersistedDocument,
  ensureSearchTestSchemas,
} from "../../workflows/container-contents/search/searchDocuments.testFixtures";

test("Tearleads containerContents facade ensures, lists, and queries calendar items", async () => {
  const { close, execSql } = await createTestExecSql(
    "client-container-contents-calendar",
  );
  try {
    await ensureSearchTestSchemas(execSql);
    await saveTestContainer({
      execSql,
      id: "root-1",
      name: "Root",
      parentId: null,
      timestamp: "2026-08-01T00:00:00.000Z",
    });

    const calDoc = await createCalendarTestDoc({
      calendarName: "Personal",
      color: "teal",
      events: [
        {
          id: "e1",
          fields: {
            allDay: "true",
            startDate: "2026-08-12",
            title: "Flight",
          },
        },
      ],
    });
    await createPersistedDocument({
      containerId: "root-1",
      doc: calDoc,
      documentKind: "calendar",
      execSql,
      localId: "cal-1",
      projectSearch: false,
      title: "Personal",
      updatedAt: "2026-08-01T00:00:00.000Z",
    });

    const sdk = new Tearleads({
      database: { execSql, id: "client-container-contents-calendar" },
      documentProjectors: createDocumentProjectorRegistry(
        CALENDAR_TEST_PROJECTORS,
      ),
    });

    expect(await sdk.containerContents.ensureDocumentCalendarIndex()).toEqual({
      aborted: false,
      indexedCount: 1,
      indexedThisRun: 1,
      totalCount: 1,
    });

    const sources = await sdk.containerContents.listCalendarSources({
      scope: { kind: "global" },
    });
    expect(sources.sources.map((source) => source.localId)).toEqual(["cal-1"]);

    const items = await sdk.containerContents.queryCalendarItems({
      rangeEnd: "2026-08-31",
      rangeStart: "2026-08-01",
      scope: { kind: "global" },
    });
    expect(items.items.map((item) => item.title)).toEqual(["Flight"]);

    const searchResult = await sdk.containerContents.searchCalendarItems({
      query: "Flight",
      scope: { kind: "global" },
    });
    expect(searchResult.totalCount).toBe(1);
    expect(searchResult.items.map((item) => item.title)).toEqual(["Flight"]);
    expect(searchResult.items[0]?.matchSource).toBe("word");
  } finally {
    close();
  }
});
