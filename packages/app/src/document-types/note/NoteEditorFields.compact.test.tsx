import { afterEach, expect, test } from "bun:test";
import type { DocumentAttachment, DocumentStore } from "@tearleads/client-sdk";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { createRef } from "react";
import { DocumentContext } from "../../stores/documents/DocumentsProvider";
import { NoteEditorFields } from "./NoteEditorFields";

afterEach(cleanup);

function noop() {
  return undefined;
}

type NoteEditorFieldsProps = Parameters<typeof NoteEditorFields>[0];

function buildCompactNote(overrides: Partial<NoteEditorFieldsProps> = {}) {
  const props: NoteEditorFieldsProps = {
    attachments: [],
    attachmentStatusBySlotId: {},
    attachmentStorageKeyBySlotId: {},
    canAttach: true,
    compactLayout: true,
    dragActive: false,
    fileInputId: "compact-note-file-input",
    fileInputRef: createRef<HTMLInputElement>(),
    handleDownloadAttachment: noop,
    handleDragEnter: noop,
    handleDragLeave: noop,
    handleDragOver: noop,
    handleDrop: noop,
    handleRemoveAttachment: noop,
    handleSelectedFiles: noop,
    imageUrlBySlotId: {},
    ready: true,
    readOnly: false,
    setText: noop,
    syncing: false,
    text: "Field notes",
    ...overrides,
  };
  return <NoteEditorFields {...props} />;
}

const imageAttachment: DocumentAttachment = {
  byteLength: 1024,
  contentSha256: "1".repeat(64),
  mimeType: "image/png",
  name: "diagram.png",
  slotId: "slot-1",
};

const pdfAttachment: DocumentAttachment = {
  byteLength: 2048,
  contentSha256: "2".repeat(64),
  mimeType: "application/pdf",
  name: "spec.pdf",
  slotId: "slot-2",
};

test("compact read-only note with no attachments omits the attachments tray", () => {
  const view = render(buildCompactNote({ readOnly: true }));

  expect(view.container.querySelector(".note-document-dropzone")).toBeNull();
  expect(view.getByRole("article", { name: "Note (read only)" })).toBeTruthy();
});

test("compact editable note with no attachments shows a single-row bar without empty-state copy", () => {
  const view = render(buildCompactNote());

  expect(
    view.container.querySelector(".note-document-dropzone--compact"),
  ).toBeTruthy();
  expect(view.getByText("Attachments")).toBeTruthy();
  expect(view.getByRole("button", { name: "Upload" })).toBeTruthy();
  expect(view.queryByText("No attachments yet.")).toBeNull();

  // When a blob picker is available, both actions share the single row cleanly.
  view.rerender(buildCompactNote({ handleSelectBlob: noop }));
  expect(view.getByRole("button", { name: "Upload" })).toBeTruthy();
  expect(view.getByRole("button", { name: "Attach Existing" })).toBeTruthy();
  expect(view.queryByText("No attachments yet.")).toBeNull();
});

test("compact note with existing attachments starts collapsed and toggles open on demand", () => {
  const view = render(
    buildCompactNote({
      attachments: [imageAttachment, pdfAttachment],
      attachmentStatusBySlotId: {
        "slot-1": "syncing",
        "slot-2": "unavailable",
      },
      handleSelectBlob: noop,
    }),
  );

  const toggle = view.getByRole("button", { name: /Attachments · 2/u });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  // Highest-priority attention status surfaces even while collapsed.
  expect(within(toggle).getByText("Unavailable")).toBeTruthy();
  // List stays hidden until expanded so the note keeps the screen.
  expect(view.queryByRole("list", { name: "Attachments" })).toBeNull();
  // Quick attach controls remain 1-tap accessible on the compact bar.
  expect(view.getByRole("button", { name: "Upload" })).toBeTruthy();
  expect(view.getByRole("button", { name: "Attach Existing" })).toBeTruthy();

  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(within(toggle).queryByText("Unavailable")).toBeNull();
  const list = view.getByRole("list", { name: "Attachments" });
  expect(within(list).getByText("diagram.png")).toBeTruthy();
  expect(within(list).getByText("spec.pdf")).toBeTruthy();
  expect(within(list).getByText("Syncing")).toBeTruthy();
  expect(within(list).getByText("Unavailable")).toBeTruthy();

  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(view.queryByRole("list", { name: "Attachments" })).toBeNull();
});

test("compact drawer auto-expands on attach and resets when cleared or switching notes", () => {
  const first = {} as DocumentStore;
  const second = {} as DocumentStore;
  const view = render(
    <DocumentContext.Provider value={first}>
      {buildCompactNote({ attachments: [], attachmentsAddedRevision: 0 })}
    </DocumentContext.Provider>,
  );

  // Revision bumps before the new attachment snapshot lands; list opens as
  // soon as the attachment arrives instead of collapsing back to empty.
  view.rerender(
    <DocumentContext.Provider value={first}>
      {buildCompactNote({ attachments: [], attachmentsAddedRevision: 1 })}
    </DocumentContext.Provider>,
  );
  view.rerender(
    <DocumentContext.Provider value={first}>
      {buildCompactNote({
        attachments: [imageAttachment],
        attachmentsAddedRevision: 1,
      })}
    </DocumentContext.Provider>,
  );
  expect(
    view
      .getByRole("button", { name: /Attachments · 1/u })
      .getAttribute("aria-expanded"),
  ).toBe("true");
  expect(view.getByRole("list", { name: "Attachments" })).toBeTruthy();

  // Switching to another note with attachments collapses the drawer again.
  view.rerender(
    <DocumentContext.Provider value={second}>
      {buildCompactNote({
        attachments: [pdfAttachment],
        attachmentsAddedRevision: 1,
      })}
    </DocumentContext.Provider>,
  );
  expect(
    view
      .getByRole("button", { name: /Attachments · 1/u })
      .getAttribute("aria-expanded"),
  ).toBe("false");
  expect(view.queryByRole("list", { name: "Attachments" })).toBeNull();

  // Expand then clear all attachments -> collapses back so a later arrival
  // does not pop open unasked.
  fireEvent.click(view.getByRole("button", { name: /Attachments · 1/u }));
  expect(view.getByRole("list", { name: "Attachments" })).toBeTruthy();
  view.rerender(
    <DocumentContext.Provider value={second}>
      {buildCompactNote({ attachments: [], attachmentsAddedRevision: 1 })}
    </DocumentContext.Provider>,
  );
  view.rerender(
    <DocumentContext.Provider value={second}>
      {buildCompactNote({
        attachments: [pdfAttachment],
        attachmentsAddedRevision: 1,
      })}
    </DocumentContext.Provider>,
  );
  expect(
    view
      .getByRole("button", { name: /Attachments · 1/u })
      .getAttribute("aria-expanded"),
  ).toBe("false");
});
