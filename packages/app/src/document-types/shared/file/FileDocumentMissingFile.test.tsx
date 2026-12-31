import { afterEach, expect, spyOn, test } from "bun:test";
import type { DocumentSnapshot, DocumentStore } from "@tearleads/client-sdk";
import { WindowMenuProvider } from "@tearleads/windowing";
import { act, cleanup, render } from "@testing-library/react";
import * as Sdk from "../../../providers/sdk/TearleadsProvider";
import {
  DocumentContext,
  DocumentReadOnlyContext,
} from "../../../stores/documents/DocumentsProvider";
import { FileDocument } from "./FileDocument";
import { FILE_DOCUMENT_ATTACHMENT_NOTICES } from "./fileDocumentAttachmentNotice";

const restorers: Array<() => void> = [];
afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) restore();
});

/** An imported document, as it is before its file is attached. */
const IMPORTED: DocumentSnapshot = {
  attachments: [],
  attachmentStatusBySlotId: {},
  attachmentStorageKeyBySlotId: {},
  canAttach: true,
  canWrite: true,
  currentAuthorId: "user-1",
  documentId: null,
  documentKind: "generic_file",
  effectiveAccessLevel: "admin",
  fieldValidationIssues: [],
  icon: null,
  ready: true,
  rows: [],
  structuredFields: { fileName: "report.bin" },
  syncing: false,
  text: "",
  title: "report.bin",
};
const NOTICES = [
  FILE_DOCUMENT_ATTACHMENT_NOTICES.noFile,
  FILE_DOCUMENT_ATTACHMENT_NOTICES.noFileReadOnly,
];

function openDocument(initial: Partial<DocumentSnapshot>, readOnly = false) {
  let snapshot = { ...IMPORTED, ...initial };
  const listeners = new Set<() => void>();
  const store = {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as DocumentStore;
  const runtime = spyOn(Sdk, "useTearleadsRuntime").mockReturnValue({
    infra: { blobStore: null },
    util: { logError: () => undefined },
  } as unknown as ReturnType<typeof Sdk.useTearleadsRuntime>);
  restorers.push(() => runtime.mockRestore());
  const view = render(
    <WindowMenuProvider>
      <DocumentContext.Provider value={store}>
        <DocumentReadOnlyContext.Provider value={readOnly}>
          <FileDocument title="File" />
        </DocumentReadOnlyContext.Provider>
      </DocumentContext.Provider>
    </WindowMenuProvider>,
  );
  return {
    change: (patch: Partial<DocumentSnapshot>) =>
      act(() => {
        snapshot = { ...snapshot, ...patch };
        for (const listener of listeners) listener();
      }),
    shown: () => NOTICES.filter((notice) => view.queryByText(notice) !== null),
  };
}

test("a missing file is reported once nothing is about to add it, until it arrives", () => {
  const document = openDocument({ waitsForFile: true });
  expect(document.shown()).toEqual([]);

  document.change({ waitsForFile: undefined });
  expect(document.shown()).toEqual([FILE_DOCUMENT_ATTACHMENT_NOTICES.noFile]);

  document.change({
    attachments: [
      {
        byteLength: 3,
        contentSha256: "1".repeat(64),
        mimeType: "application/octet-stream",
        name: "report.bin",
        slotId: "file",
      },
    ],
  });
  expect(document.shown()).toEqual([]);
});

test("somebody who cannot write is not asked to import the file", () => {
  expect(openDocument({ canWrite: false }).shown()).toEqual([
    FILE_DOCUMENT_ATTACHMENT_NOTICES.noFileReadOnly,
  ]);
  cleanup();
  // A document in the Trash, whatever the user's access is.
  expect(openDocument({}, true).shown()).toEqual([
    FILE_DOCUMENT_ATTACHMENT_NOTICES.noFileReadOnly,
  ]);
});

test("a document that has not loaded its content does not say it has no file", () => {
  const document = openDocument({ structuredFields: { fileName: "" } });
  expect(document.shown()).toEqual([]);

  document.change({
    ready: false,
    structuredFields: IMPORTED.structuredFields,
  });
  expect(document.shown()).toEqual([]);

  document.change({ ready: true });
  expect(document.shown()).toEqual([FILE_DOCUMENT_ATTACHMENT_NOTICES.noFile]);
});
