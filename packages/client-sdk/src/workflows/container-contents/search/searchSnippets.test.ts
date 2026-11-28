import { describe, expect, test } from "bun:test";
import {
  buildDocumentSearchSnippet,
  foldSearchText,
  highlightSearchText,
} from "./searchSnippets";

describe("highlightSearchText", () => {
  test("highlights case-insensitive and diacritic-folded matches safely", () => {
    const segments = highlightSearchText("Résumé for Café Alpha", [
      "resume",
      "cafe",
    ]);
    expect(segments).toEqual([
      { highlighted: true, text: "Résumé" },
      { highlighted: false, text: " for " },
      { highlighted: true, text: "Café" },
      { highlighted: false, text: " Alpha" },
    ]);
  });

  test("merges overlapping highlight spans cleanly", () => {
    const segments = highlightSearchText("VIN 1HGCM82633A984210", [
      "82633",
      "633A98",
    ]);
    expect(segments).toEqual([
      { highlighted: false, text: "VIN 1HGCM" },
      { highlighted: true, text: "82633A98" },
      { highlighted: false, text: "4210" },
    ]);
  });

  test("does not swallow a following precomposed accented letter while keeping NFD combining marks", () => {
    expect(highlightSearchText("café", ["f"])).toEqual([
      { highlighted: false, text: "ca" },
      { highlighted: true, text: "f" },
      { highlighted: false, text: "é" },
    ]);
    expect(highlightSearchText("résumé", ["r"])).toEqual([
      { highlighted: true, text: "r" },
      { highlighted: false, text: "ésumé" },
    ]);
    expect(highlightSearchText("cafe\u0301", ["e"])).toEqual([
      { highlighted: false, text: "caf" },
      { highlighted: true, text: "e\u0301" },
    ]);
    // Spacing Unicode Diacritic characters (`^`, `` ` ``) are not combining marks.
    expect(highlightSearchText("foo^bar`baz", ["foo"])).toEqual([
      { highlighted: true, text: "foo" },
      { highlighted: false, text: "^bar`baz" },
    ]);
    expect(foldSearchText("^`·")).toBe("^`·");
  });
});

describe("buildDocumentSearchSnippet", () => {
  test("prefers structured, then attachment, then body matches", () => {
    const snippet = buildDocumentSearchSnippet({
      attachmentText: "receipt_2026.pdf",
      bodyText: "Mentions receipt in body too",
      structuredText: "Vendor: Acme Supplies",
      terms: ["receipt"],
    });
    expect(snippet).toEqual({
      field: "attachment",
      segments: [
        { highlighted: true, text: "receipt" },
        { highlighted: false, text: "_2026.pdf" },
      ],
    });
  });

  test("windows long body text around the first match with ellipses", () => {
    const prefix = "word ".repeat(30);
    const suffix = " trailing".repeat(30);
    const snippet = buildDocumentSearchSnippet({
      attachmentText: "",
      bodyText: `${prefix}targetNeedle${suffix}`,
      structuredText: "",
      terms: ["targetneedle"],
    });
    expect(snippet?.field).toBe("body");
    const joined = snippet?.segments.map((segment) => segment.text).join("");
    expect(joined?.startsWith("…")).toBe(true);
    expect(joined?.endsWith("…")).toBe(true);
    expect(
      snippet?.segments.some(
        (segment) => segment.highlighted && segment.text === "targetNeedle",
      ),
    ).toBe(true);
  });

  test("falls back to unhighlighted preview when only the title matched", () => {
    const snippet = buildDocumentSearchSnippet({
      attachmentText: "",
      bodyText: "First paragraph of the document.",
      structuredText: "",
      terms: ["titleonly"],
    });
    expect(snippet).toEqual({
      field: "body",
      segments: [
        { highlighted: false, text: "First paragraph of the document." },
      ],
    });
  });

  test("returns null when all non-title fields are empty", () => {
    expect(
      buildDocumentSearchSnippet({
        attachmentText: "",
        bodyText: "",
        structuredText: "",
        terms: ["anything"],
      }),
    ).toBeNull();
  });
});
