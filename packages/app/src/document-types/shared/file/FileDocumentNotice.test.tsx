import { afterEach, expect, test } from "bun:test";
import { WindowMenuProvider } from "@tearleads/windowing";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { FileDocumentFields } from "./FileDocument";
import {
  FILE_DOCUMENT_ATTACHMENT_NOTICES,
  resolveFileDocumentAttachmentNotice,
} from "./fileDocumentAttachmentNotice";

afterEach(cleanup);

/** Somebody who may write looks at a document that waits for no import. */
const VIEWER = { canImport: true, shouldReportMissingFile: true };

function renderFields(attachmentNotice: string | null) {
  return render(
    <WindowMenuProvider>
      <FileDocumentFields
        attachmentNotice={attachmentNotice}
        canWrite
        downloadDisabled={false}
        downloadError={null}
        editDisabled={false}
        fileName="report.png"
        isEditing={false}
        onCommitFileName={() => undefined}
        onDownload={() => undefined}
        onToggleEditing={() => undefined}
        readFields={[{ label: "File Type", value: "image/png" }]}
      />
    </WindowMenuProvider>,
  );
}

test("surfaces a held file that differs from the document's recorded version", () => {
  const silent = renderFields(null);
  expect(
    silent.queryByText(FILE_DOCUMENT_ATTACHMENT_NOTICES.differs),
  ).toBeNull();
  silent.unmount();
  const flagged = renderFields(FILE_DOCUMENT_ATTACHMENT_NOTICES.differs);
  expect(
    flagged.getByText(FILE_DOCUMENT_ATTACHMENT_NOTICES.differs),
  ).toBeTruthy();
});

test("the differs notice follows the latest slot with local bytes", () => {
  const attachments = [{ slotId: "old" }, { slotId: "current" }];
  expect(
    resolveFileDocumentAttachmentNotice({
      ...VIEWER,
      attachments,
      attachmentStatusBySlotId: { current: "intent-mismatch" },
      attachmentStorageKeyBySlotId: { current: "held", old: "held-old" },
    }),
  ).toBe(FILE_DOCUMENT_ATTACHMENT_NOTICES.differs);
  // A mismatch on a superseded slot, or no local bytes at all, is not reported.
  expect(
    resolveFileDocumentAttachmentNotice({
      ...VIEWER,
      attachments,
      attachmentStatusBySlotId: { old: "intent-mismatch" },
      attachmentStorageKeyBySlotId: { current: "held", old: "held-old" },
    }),
  ).toBeNull();
  expect(
    resolveFileDocumentAttachmentNotice({
      ...VIEWER,
      attachments,
      attachmentStatusBySlotId: { current: "intent-mismatch" },
      attachmentStorageKeyBySlotId: {},
    }),
  ).toBeNull();
});

test("an unavailable held file is reported with a retry", () => {
  expect(
    resolveFileDocumentAttachmentNotice({
      ...VIEWER,
      attachments: [{ slotId: "old" }, { slotId: "current" }],
      attachmentStatusBySlotId: { current: "unavailable" },
      attachmentStorageKeyBySlotId: { old: "held-old" },
    }),
  ).toBe(FILE_DOCUMENT_ATTACHMENT_NOTICES.unavailable);
  let retries = 0;
  const element = (retryingDownload: boolean) => (
    <WindowMenuProvider>
      <FileDocumentFields
        attachmentNotice={FILE_DOCUMENT_ATTACHMENT_NOTICES.unavailable}
        canWrite={false}
        downloadDisabled
        downloadError={null}
        editDisabled
        fileName="report.png"
        isEditing={false}
        onCommitFileName={() => undefined}
        onDownload={() => undefined}
        onRetryDownload={() => {
          retries += 1;
        }}
        onToggleEditing={() => undefined}
        readFields={[]}
        retryingDownload={retryingDownload}
      />
    </WindowMenuProvider>
  );
  const view = render(element(false));
  const retry = view.getByRole("button", {
    name: "Retry Download",
  }) as HTMLButtonElement;
  fireEvent.click(retry);
  expect(retries).toBe(1);

  view.rerender(element(true));
  expect(retry.getAttribute("aria-busy")).toBe("true");
  expect(retry.disabled).toBe(true);
});

test("a document without a file says so, unless an import is about to add it", () => {
  const empty = {
    attachments: [],
    attachmentStatusBySlotId: {},
    attachmentStorageKeyBySlotId: {},
  };
  expect(resolveFileDocumentAttachmentNotice({ ...empty, ...VIEWER })).toBe(
    FILE_DOCUMENT_ATTACHMENT_NOTICES.noFile,
  );
  expect(
    resolveFileDocumentAttachmentNotice({
      ...empty,
      ...VIEWER,
      canImport: false,
    }),
  ).toBe(FILE_DOCUMENT_ATTACHMENT_NOTICES.noFileReadOnly);
  expect(
    resolveFileDocumentAttachmentNotice({
      ...empty,
      ...VIEWER,
      shouldReportMissingFile: false,
    }),
  ).toBeNull();
  // A file that is named but not downloaded yet is not missing.
  expect(
    resolveFileDocumentAttachmentNotice({
      ...empty,
      ...VIEWER,
      attachments: [{ slotId: "current" }],
    }),
  ).toBeNull();
});
