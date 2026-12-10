import { expect, test } from "bun:test";
import {
  dispatchPdfFindCommand,
  PDF_FIND_STATE,
  type PdfFindEventBus,
  parsePdfFindMatchesUpdate,
} from "./pdfFindBridge";

function createFakeEventBus() {
  const dispatched: Array<{ data: Record<string, unknown>; name: string }> = [];
  const bus: PdfFindEventBus = {
    dispatch: (name, data) => {
      dispatched.push({ data, name });
    },
    off: () => undefined,
    on: () => undefined,
  };
  return { bus, dispatched };
}

test("dispatches search, step, case-sensitivity, and close commands to PDF.js EventBus", () => {
  const { bus, dispatched } = createFakeEventBus();

  dispatchPdfFindCommand(bus, {
    matchCase: false,
    query: "invoice",
    type: "search",
  });
  dispatchPdfFindCommand(bus, {
    findPrevious: true,
    matchCase: false,
    query: "invoice",
    type: "again",
  });
  dispatchPdfFindCommand(bus, {
    matchCase: true,
    query: "invoice",
    type: "casesensitivitychange",
  });
  dispatchPdfFindCommand(bus, { type: "close" });

  expect(dispatched).toEqual([
    {
      data: {
        caseSensitive: false,
        entireWord: false,
        findPrevious: false,
        highlightAll: true,
        phraseSearch: true,
        query: "invoice",
        source: null,
        type: "",
      },
      name: "find",
    },
    {
      data: {
        caseSensitive: false,
        entireWord: false,
        findPrevious: true,
        highlightAll: true,
        phraseSearch: true,
        query: "invoice",
        source: null,
        type: "again",
      },
      name: "find",
    },
    {
      data: {
        caseSensitive: true,
        entireWord: false,
        findPrevious: false,
        highlightAll: true,
        phraseSearch: true,
        query: "invoice",
        source: null,
        type: "casesensitivitychange",
      },
      name: "find",
    },
    {
      data: { source: null },
      name: "findbarclose",
    },
  ]);
});

test("parses PDFFindController match counts and pending state safely", () => {
  expect(
    parsePdfFindMatchesUpdate({
      matchesCount: { current: 2, total: 5 },
      rawQuery: "invoice",
      state: PDF_FIND_STATE.FOUND,
    }),
  ).toEqual({
    activeIndex: 1,
    matchCount: 5,
    pending: false,
    rawQuery: "invoice",
  });

  expect(
    parsePdfFindMatchesUpdate({
      matchesCount: { current: 0, total: 0 },
      state: PDF_FIND_STATE.PENDING,
    }),
  ).toEqual({ activeIndex: -1, matchCount: 0, pending: true, rawQuery: null });

  expect(
    parsePdfFindMatchesUpdate({
      matchesCount: { current: 0, total: 0 },
      state: PDF_FIND_STATE.NOT_FOUND,
    }),
  ).toEqual({ activeIndex: -1, matchCount: 0, pending: false, rawQuery: null });

  expect(
    parsePdfFindMatchesUpdate({
      matchesCount: { current: 99, total: 3 },
      state: PDF_FIND_STATE.WRAPPED,
    }),
  ).toEqual({ activeIndex: 2, matchCount: 3, pending: false, rawQuery: null });

  expect(parsePdfFindMatchesUpdate(null)).toBeNull();
});
