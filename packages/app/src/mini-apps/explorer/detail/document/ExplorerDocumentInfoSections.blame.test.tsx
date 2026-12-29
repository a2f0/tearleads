import { afterEach, expect, test } from "bun:test";
import type { DocumentInfo } from "@tearleads/client-sdk";
import { cleanup, render } from "@testing-library/react";
import { type ComponentType, createElement } from "react";
import {
  ExplorerDocumentInfoBlameSection,
  ExplorerDocumentInfoCharacterBlameSection,
  ExplorerDocumentInfoFieldBlameSection,
  ExplorerDocumentInfoRowBlameSection,
} from "./ExplorerDocumentInfoGeneralSections";
import {
  createAttributionDetails,
  createDocumentInfo,
  createRemoteInfoWith,
} from "./ExplorerDocumentInfoSections.testFixtures";

afterEach(() => cleanup());

function renderBlameSection(
  Section: ComponentType<{ documentInfo: DocumentInfo }>,
  attributionOverrides: Parameters<typeof createAttributionDetails>[0],
) {
  return render(
    createElement(Section, {
      documentInfo: createDocumentInfo({
        attribution: createAttributionDetails(attributionOverrides),
        remoteInfo: createRemoteInfoWith(),
      }),
    }),
  );
}

function expectHiddenBlameSection(
  Section: ComponentType<{ documentInfo: DocumentInfo }>,
  attributionOverrides: Parameters<typeof createAttributionDetails>[0],
  selector: string,
) {
  const view = renderBlameSection(Section, attributionOverrides);
  expect(view.container.querySelector(selector)).toBeNull();
}

test("character blame section lists live-character counts per writer", () => {
  const view = renderBlameSection(ExplorerDocumentInfoCharacterBlameSection, {
    characterBlame: {
      writers: [
        {
          writerUserId: "writer-1",
          writerKeyFingerprint: "fingerprint-1",
          characterCount: 8,
        },
        {
          writerUserId: "writer-2",
          writerKeyFingerprint: "fingerprint-2",
          characterCount: 3,
        },
      ],
      totalCharacterCount: 13,
      unattributedCharacterCount: 2,
    },
  });

  expect(view.getByText("8 characters")).toBeTruthy();
  expect(view.getByText("3 characters")).toBeTruthy();
  // Characters no segment covers get their own row.
  expect(view.getByText("Unattributed")).toBeTruthy();
  expect(view.getByText("2 characters")).toBeTruthy();
});

test("character blame section is hidden when blame is unavailable", () => {
  expectHiddenBlameSection(
    ExplorerDocumentInfoCharacterBlameSection,
    { characterBlame: null },
    "table",
  );
});

test("character blame section is hidden for an empty document", () => {
  expectHiddenBlameSection(
    ExplorerDocumentInfoCharacterBlameSection,
    {
      characterBlame: {
        writers: [],
        totalCharacterCount: 0,
        unattributedCharacterCount: 0,
      },
    },
    "table",
  );
});

test("character blame section shows unattributed-only text", () => {
  // The document has characters but the attribution feed covers none of them yet
  // — surface the unattributed count rather than hiding the section.
  const view = renderBlameSection(ExplorerDocumentInfoCharacterBlameSection, {
    characterBlame: {
      writers: [],
      totalCharacterCount: 4,
      unattributedCharacterCount: 4,
    },
  });

  expect(view.getByText("Unattributed")).toBeTruthy();
  expect(view.getByText("4 characters")).toBeTruthy();
});

test("blame section renders prose runs tinted per writer with a legend", () => {
  const view = renderBlameSection(ExplorerDocumentInfoBlameSection, {
    blameRanges: [
      {
        startIndex: 0,
        endIndex: 2,
        text: "Hi",
        writerUserId: "alice",
        writerKeyFingerprint: "fp-alice",
        authorityKind: "direct",
      },
      {
        startIndex: 2,
        endIndex: 8,
        text: " there",
        writerUserId: "bob",
        writerKeyFingerprint: "fp-bob",
        authorityKind: "direct",
      },
    ],
  });

  expect(view.container.querySelector(".explorer-blame-prose")).toBeTruthy();
  expect(view.getByText("Hi")).toBeTruthy();
  expect(view.getByText("there")).toBeTruthy();
  // The writer's signing identity is carried on each run's tooltip; the legend
  // repeats it, so the identity appears more than once.
  expect(view.getAllByTitle("alice · fp-alice").length).toBeGreaterThan(0);
  expect(view.getAllByTitle("bob · fp-bob").length).toBeGreaterThan(0);
});

test("blame section renders an unattributed run with its legend entry", () => {
  const view = renderBlameSection(ExplorerDocumentInfoBlameSection, {
    blameRanges: [
      {
        startIndex: 0,
        endIndex: 5,
        text: "draft",
        writerUserId: null,
        writerKeyFingerprint: null,
        authorityKind: null,
      },
    ],
  });

  expect(view.getByText("draft")).toBeTruthy();
  expect(view.getByText("Unattributed")).toBeTruthy();
});

test("blame section is hidden when ranges are unavailable", () => {
  expectHiddenBlameSection(
    ExplorerDocumentInfoBlameSection,
    { blameRanges: null },
    ".explorer-blame-prose",
  );
});

test("blame section is hidden for an empty document", () => {
  expectHiddenBlameSection(
    ExplorerDocumentInfoBlameSection,
    { blameRanges: [] },
    ".explorer-blame-prose",
  );
});

test("field blame section renders each field's writer with an unattributed row", () => {
  const view = renderBlameSection(ExplorerDocumentInfoFieldBlameSection, {
    fieldBlame: [
      {
        fieldKey: "firstName",
        writerUserId: "alice",
        writerKeyFingerprint: "fp-alice",
      },
      {
        fieldKey: "lastName",
        writerUserId: null,
        writerKeyFingerprint: null,
      },
    ],
  });

  // Field keys are humanized for display; the writer identity is on the value
  // cell's tooltip, and an unresolved field shows the Unattributed label.
  expect(view.getByText("First Name")).toBeTruthy();
  expect(view.getByText("Last Name")).toBeTruthy();
  expect(view.getByTitle("alice · fp-alice")).toBeTruthy();
  expect(view.getByText("Unattributed")).toBeTruthy();
});

test("field blame section is hidden when field blame is unavailable", () => {
  expectHiddenBlameSection(
    ExplorerDocumentInfoFieldBlameSection,
    { fieldBlame: null },
    "table",
  );
});

test("field blame section is hidden for a document with no fields", () => {
  expectHiddenBlameSection(
    ExplorerDocumentInfoFieldBlameSection,
    { fieldBlame: [] },
    "table",
  );
});

test("row blame section renders creator, updater, and per-cell writers", () => {
  const view = renderBlameSection(ExplorerDocumentInfoRowBlameSection, {
    rowBlame: [
      {
        createdBy: {
          writerKeyFingerprint: "fp-alice",
          writerUserId: "alice",
        },
        fieldBlame: [
          {
            fieldKey: "streetAddress",
            writerKeyFingerprint: "fp-bob",
            writerUserId: "bob",
          },
          {
            fieldKey: "postalCode",
            writerKeyFingerprint: null,
            writerUserId: null,
          },
        ],
        rowId: "row-1",
        updatedBy: {
          writerKeyFingerprint: "fp-bob",
          writerUserId: "bob",
        },
      },
    ],
  });

  expect(view.getByText("row-1 · Created")).toBeTruthy();
  expect(view.getByText("row-1 · Updated")).toBeTruthy();
  expect(view.getByText("row-1 · Street Address")).toBeTruthy();
  expect(view.getByText("row-1 · Postal Code")).toBeTruthy();
  expect(view.getByTitle("alice · fp-alice")).toBeTruthy();
  expect(view.getAllByTitle("bob · fp-bob").length).toBe(2);
  expect(view.getByText("Unattributed")).toBeTruthy();
});

test("row blame section is hidden when row blame is unavailable or empty", () => {
  expectHiddenBlameSection(
    ExplorerDocumentInfoRowBlameSection,
    { rowBlame: null },
    "table",
  );
  expectHiddenBlameSection(
    ExplorerDocumentInfoRowBlameSection,
    { rowBlame: [] },
    "table",
  );
});
