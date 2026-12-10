import { describe, expect, test } from "bun:test";
import {
  normalizeDocumentCalendarProjection,
  parseCalendarExdates,
  serializeCalendarExdates,
} from "../../../data/documents/documentCalendarProjection";
import {
  capDocumentSearchProjection,
  DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS,
  DOCUMENT_SEARCH_MAX_BODY_CHARS,
  DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
  DOCUMENT_SEARCH_MAX_TITLE_CHARS,
  DOCUMENT_SEARCH_MAX_TYPE_CHARS,
  extractDefaultDocumentSearchProjection,
  normalizeDocumentSearchText,
} from "../../../data/documents/documentSearchProjection";
import {
  ENV_FILE_DOCUMENT_KIND,
  ENV_FILE_VARIABLE_VALUE_FIELD,
} from "../../../data/documents/envFile";
import {
  DatabaseUnavailableError,
  isDatabaseTransactionBusyError,
  isDatabaseUnavailableError,
} from "../../../data/sqlite/availability/databaseUnavailable";
import { parseHybridSearchQuery } from "./searchQueryParser";
import {
  buildDocumentSearchSnippet,
  buildWindowedSearchSegments,
  foldSearchText,
  highlightSearchText,
} from "./searchSnippets";

describe("Rust persistence & search SDK wrapper parity", () => {
  test("hybrid search handles U+FEFF whitespace, emoji, combining marks, and empty input", () => {
    expect(parseHybridSearchQuery("\uFEFF   \t\n")).toMatchObject({
      highlightTerms: [],
      isEmpty: true,
      shortTerms: [],
      terms: [],
      trigramMatchExpr: null,
      wordMatchExpr: null,
    });
    expect(parseHybridSearchQuery("\uFEFFhello\uFEFFworld")).toMatchObject({
      highlightTerms: ["hello", "world"],
      isEmpty: false,
      trigramMatchExpr: '"hello" "world"',
      wordMatchExpr: '"hello"* "world"*',
    });
    expect(parseHybridSearchQuery("🎉🎉 e\u0301x")).toMatchObject({
      isEmpty: true,
      shortTerms: ["🎉🎉", "e\u0301x"],
      trigramMatchExpr: null,
      wordMatchExpr: null,
    });
  });

  test("snippet highlighting and windowing preserve combining marks, Thai Mn, Mc, and ellipses", () => {
    expect(foldSearchText("Café\u0301")).toBe("cafe");
    // Thai U+0E31 / U+0E34 are General_Category=Mn with canonical combining class 0.
    expect(foldSearchText("ก\u0E31ก\u0E34")).toBe("กก");
    // U+1D165 is General_Category=Mc (spacing combining mark) and must NOT be stripped.
    expect(foldSearchText("a\u{1D165}b")).toBe("a\u{1D165}b");
    expect(highlightSearchText("cafe\u0301 bar", ["e"])).toEqual([
      { highlighted: false, text: "caf" },
      { highlighted: true, text: "e\u0301" },
      { highlighted: false, text: " bar" },
    ]);
    expect(
      buildWindowedSearchSegments("alpha beta gamma", ["missing"], {
        requireMatch: true,
      }),
    ).toBeNull();
    const snippet = buildDocumentSearchSnippet({
      attachmentText: "",
      bodyText: `${"alpha ".repeat(30)}NeedleTerm${" omega".repeat(30)}`,
      structuredText: "",
      terms: ["needleterm"],
    });
    expect(snippet?.field).toBe("body");
    expect(snippet?.segments.at(0)?.text).toBe("…");
    expect(snippet?.segments.at(-1)?.text).toBe("…");
  });

  test("secret-field filtering pins env_file constants, passcode protected rows, and search caps", () => {
    // Pin cross-language literals in Rust `persistence/projections.rs` to TS constants.
    expect(ENV_FILE_DOCUMENT_KIND).toBe("env_file");
    expect(ENV_FILE_VARIABLE_VALUE_FIELD).toBe("value");

    const envProj = extractDefaultDocumentSearchProjection({
      attachments: [],
      documentKind: ENV_FILE_DOCUMENT_KIND,
      rows: [
        {
          fields: {
            key: "DATABASE_URL",
            recordType: "env_var",
            [ENV_FILE_VARIABLE_VALUE_FIELD]: "postgres://secret-password",
          },
          id: "r1",
        },
      ],
      structuredFields: {},
      text: "RAW_SECRET=do-not-index",
      title: ".env.prod",
    });
    expect(envProj.bodyText).toBe("");
    expect(envProj.structuredText).toBe("DATABASE_URL");
    expect(envProj.structuredText).not.toContain("secret-password");

    const passcodeProj = extractDefaultDocumentSearchProjection({
      attachments: [],
      documentKind: "passcode",
      rows: [
        {
          fields: {
            label: "API Key",
            protected: "true",
            value: "top-secret-token",
          },
          id: "r1",
        },
        {
          fields: {
            label: "Hint",
            protected: "false",
            value: "public-hint",
          },
          id: "r2",
        },
      ],
      structuredFields: {
        otp: "123456",
        password: "hunter2",
        username: "alice@example.com",
      },
      text: "Vault entry",
      title: "Service Login",
    });
    expect(passcodeProj.structuredText).toContain("alice@example.com");
    expect(passcodeProj.structuredText).toContain("public-hint");
    expect(passcodeProj.structuredText).not.toContain("hunter2");
    expect(passcodeProj.structuredText).not.toContain("123456");
    expect(passcodeProj.structuredText).not.toContain("top-secret-token");

    // Verify Infinity / huge maxChars clamping, U+FEFF stripping, and UTF-16 caps.
    expect(
      normalizeDocumentSearchText("\uFEFF  hello\uFEFFworld  ", Infinity),
    ).toBe("hello world");
    expect(normalizeDocumentSearchText("a🎉b", 3)).toBe("a🎉");
    expect(normalizeDocumentSearchText("a🎉b", 2)).toBe("a");
    const capped = capDocumentSearchProjection({
      attachmentText: "a".repeat(DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS + 50),
      bodyText: "b".repeat(DOCUMENT_SEARCH_MAX_BODY_CHARS + 50),
      structuredText: "s".repeat(DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS + 50),
      title: "t".repeat(DOCUMENT_SEARCH_MAX_TITLE_CHARS + 50),
      typeText: "k".repeat(DOCUMENT_SEARCH_MAX_TYPE_CHARS + 50),
    });
    expect(capped.attachmentText.length).toBe(
      DOCUMENT_SEARCH_MAX_ATTACHMENT_CHARS,
    );
    expect(capped.bodyText.length).toBe(DOCUMENT_SEARCH_MAX_BODY_CHARS);
    expect(capped.structuredText.length).toBe(
      DOCUMENT_SEARCH_MAX_STRUCTURED_CHARS,
    );
    expect(capped.title.length).toBe(DOCUMENT_SEARCH_MAX_TITLE_CHARS);
    expect(capped.typeText.length).toBe(DOCUMENT_SEARCH_MAX_TYPE_CHARS);
  });

  test("calendar normalization and exdates match canonical sorting and clamping", () => {
    expect(serializeCalendarExdates(["2026-05-03", "bad", "2026-05-01"])).toBe(
      "2026-05-01,2026-05-03",
    );
    expect(parseCalendarExdates("2026-05-03,2026-05-01")).toEqual([
      "2026-05-01",
      "2026-05-03",
    ]);
    const normalized = normalizeDocumentCalendarProjection({
      items: [
        {
          allDay: false,
          category: "event",
          endDate: "2026-05-01",
          endTime: "08:00",
          exdates: ["2026-05-10", "2026-05-02"],
          itemKey: "k1",
          notes: "line1\r\nline2\u0007",
          repeat: "weekly",
          repeatInterval: 1500,
          repeatUntil: "2026-04-01",
          startDate: "2026-05-01",
          startTime: "09:00",
          title: "  Meeting\tTitle  ",
        },
      ],
      source: { color: " #123 ", description: "   ", timeZone: "UTC" },
    });
    expect(normalized.items).toEqual([
      {
        allDay: false,
        category: "event",
        endDate: "2026-05-01",
        endTime: null,
        exdates: ["2026-05-02", "2026-05-10"],
        itemKey: "k1",
        location: "",
        notes: "line1\nline2",
        repeat: "weekly",
        repeatInterval: 999,
        repeatUntil: "2026-05-01",
        rowId: null,
        startDate: "2026-05-01",
        startTime: "09:00",
        timeZone: null,
        title: "Meeting Title",
      },
    ]);
    expect(normalized.source).toEqual({
      color: "#123",
      description: null,
      timeZone: "UTC",
    });
  });

  test("database unavailability classifier handles cyclic causes safely", () => {
    const cyclic = new Error("outer");
    cyclic.cause = cyclic;
    expect(isDatabaseUnavailableError(cyclic)).toBe(false);
    expect(isDatabaseTransactionBusyError(cyclic)).toBe(false);
    expect(
      isDatabaseUnavailableError(new DatabaseUnavailableError("closed")),
    ).toBe(true);
  });
});
