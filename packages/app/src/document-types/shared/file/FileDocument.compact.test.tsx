import { afterEach, expect, spyOn, test } from "bun:test";
import type {
  DocumentAttachment,
  DocumentSnapshot,
  DocumentStore,
} from "@tearleads/client-sdk";
import { WindowMenuProvider, WindowToolBar } from "@tearleads/windowing";
import {
  cleanup,
  fireEvent,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import * as Sdk from "../../../providers/sdk/TearleadsProvider";
import { DocumentContext } from "../../../stores/documents/DocumentsProvider";
import { FileDocument, FileDocumentFields } from "./FileDocument";
import { formatFileDetailsSummary } from "./FileDocumentDetails";
import { FILE_DOCUMENT_ATTACHMENT_NOTICES } from "./fileDocumentAttachmentNotice";

const restorers: Array<() => void> = [];

afterEach(() => {
  cleanup();
  for (const restore of restorers.splice(0)) restore();
});

function makeAttachment(
  slotId: string,
  name: string,
  mimeType: string,
  byteLength: number,
  hashDigit: string,
): DocumentAttachment {
  return {
    byteLength,
    contentSha256: hashDigit.repeat(64),
    mimeType,
    name,
    slotId,
  };
}

const photoAttachment = makeAttachment(
  "photo-slot",
  "sunset.png",
  "image/png",
  430_080,
  "1",
);
const pdfAttachment = makeAttachment(
  "pdf-slot",
  "lease.pdf",
  "application/pdf",
  1_258_291,
  "2",
);
const audioAttachment = makeAttachment(
  "audio-slot",
  "memo.mp3",
  "audio/mpeg",
  2_200_000,
  "3",
);

const fields = (entries: ReadonlyArray<readonly [string, string]>) =>
  entries.map(([label, value]) => ({ label, value }));

const photoReadFields = fields([
  ["File Type", "image/png"],
  ["Size", "420 kB"],
  ["Last Modified", "Dec 28, 2026"],
  ["Dimensions", "1536 × 1024"],
]);

const pdfReadFields = fields([
  ["File Type", "application/pdf"],
  ["Size", "1.2 MB"],
  ["Last Modified", "Dec 28, 2026"],
  ["Pages", "12"],
]);

function buildCompactFields(
  overrides: Partial<Parameters<typeof FileDocumentFields>[0]> = {},
) {
  return (
    <WindowMenuProvider>
      <FileDocumentFields
        canWrite
        compactLayout
        downloadDisabled={false}
        downloadError={null}
        editDisabled={false}
        fileName="sunset.png"
        filePreview={{
          attachment: photoAttachment,
          content: { kind: "image", status: "ready", url: "blob:sunset" },
          kind: "image",
        }}
        isEditing={false}
        onCommitFileName={() => undefined}
        onDownload={() => undefined}
        onToggleEditing={() => undefined}
        readFields={photoReadFields}
        {...overrides}
      />
    </WindowMenuProvider>
  );
}

test("formatFileDetailsSummary produces concise scannable lines per file type", () => {
  const cases: ReadonlyArray<
    readonly [
      string,
      Parameters<typeof formatFileDetailsSummary>[0]["readFields"],
      string | null,
    ]
  > = [
    ["lease.pdf", pdfReadFields, "PDF · 1.2 MB · 12 pages"],
    [
      "one-page.pdf",
      fields([
        ["File Type", "application/pdf"],
        ["Size", "840 B"],
        ["Pages", "1"],
      ]),
      "PDF · 840 B · 1 page",
    ],
    ["sunset.png", photoReadFields, "Image · 420 kB · 1536 × 1024"],
    [
      "clip.mp4",
      fields([
        ["File Type", "video/mp4"],
        ["Size", "3.4 MB"],
        ["Duration", "0:42"],
        ["Dimensions", "1920 × 1080"],
      ]),
      "Video · 3.4 MB · 0:42",
    ],
    [
      "memo.mp3",
      fields([
        ["File Type", "audio/mpeg"],
        ["Size", "2.1 MB"],
        ["Duration", "3:07"],
      ]),
      "Audio · 2.1 MB · 3:07",
    ],
    [
      "notes.txt",
      fields([
        ["File Type", "text/plain"],
        ["Size", "14 kB"],
      ]),
      "Text · 14 kB",
    ],
    ["", [], null],
  ];

  for (const [fileName, readFields, expected] of cases) {
    expect(formatFileDetailsSummary({ fileName, readFields })).toBe(expected);
  }
});

test("compact previewed photo collapses metadata into a single Details footer bar", () => {
  const view = render(buildCompactFields());

  expect(
    view.container.querySelector(".file-document-fields--compact-fill"),
  ).toBeTruthy();
  const toggle = view.getByRole("button", { name: /Details/u });
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(toggle.getAttribute("aria-controls")).toBeNull();
  expect(within(toggle).getByText("Image · 420 kB · 1536 × 1024")).toBeTruthy();
  // Full metadata stays out of the view until expanded.
  expect(view.queryByText("File Name")).toBeNull();
  expect(view.queryByText("File Type")).toBeNull();
  expect(view.queryByText("image/png")).toBeNull();

  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  const bodyId = toggle.getAttribute("aria-controls");
  expect(bodyId).toBeTruthy();
  expect(within(toggle).queryByText("Image · 420 kB · 1536 × 1024")).toBeNull();
  expect(view.getByText("File Name")).toBeTruthy();
  expect(view.getByText("sunset.png")).toBeTruthy();
  expect(view.getByText("image/png")).toBeTruthy();
  expect(view.getByText("1536 × 1024")).toBeTruthy();

  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(view.queryByText("image/png")).toBeNull();
});

test("compact PDF and audio previews also collapse metadata into the Details tray", () => {
  const pdfView = render(
    buildCompactFields({
      fileName: "lease.pdf",
      filePreview: null,
      pdfPreview: {
        attachment: pdfAttachment,
        bytes: null,
        error: null,
        loading: true,
        onOpenExternal: null,
        storageKey: "local-pdf",
      },
      readFields: pdfReadFields,
    }),
  );
  expect(
    pdfView.container.querySelector(".file-document-fields--compact-fill"),
  ).toBeTruthy();
  const pdfToggle = pdfView.getByRole("button", { name: /Details/u });
  expect(pdfToggle.getAttribute("aria-expanded")).toBe("false");
  expect(within(pdfToggle).getByText("PDF · 1.2 MB · 12 pages")).toBeTruthy();
  expect(pdfView.queryByText("application/pdf")).toBeNull();

  cleanup();
  const audioView = render(
    buildCompactFields({
      fileName: "memo.mp3",
      filePreview: {
        attachment: audioAttachment,
        content: { kind: "audio", status: "ready", url: "blob:memo" },
        kind: "audio",
      },
      readFields: [
        { label: "File Type", value: "audio/mpeg" },
        { label: "Size", value: "2.1 MB" },
        { label: "Duration", value: "3:07" },
      ],
    }),
  );
  expect(
    audioView.container.querySelector(".file-document-fields--compact-fill"),
  ).toBeTruthy();
  const audioToggle = audioView.getByRole("button", { name: /Details/u });
  expect(audioToggle.getAttribute("aria-expanded")).toBe("false");
  expect(within(audioToggle).getByText("Audio · 2.1 MB · 3:07")).toBeTruthy();
});

test("entering edit mode auto-expands compact details for renaming and collapses back on Done", () => {
  const commits: string[] = [];
  const view = render(
    buildCompactFields({
      onCommitFileName: (value) => commits.push(value),
    }),
  );
  expect(view.queryByLabelText("File Name")).toBeNull();

  // Tapping toolbar Edit reveals the File Name input immediately.
  view.rerender(
    buildCompactFields({
      isEditing: true,
      onCommitFileName: (value) => commits.push(value),
    }),
  );
  const toggle = view.getByRole("button", { name: /Details/u });
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  const nameInput = view.getByLabelText("File Name") as HTMLInputElement;
  fireEvent.change(nameInput, { target: { value: "golden-hour.png" } });
  fireEvent.blur(nameInput);
  expect(commits).toEqual(["golden-hour.png"]);

  // Finishing edit collapses the drawer back to the single footer row.
  view.rerender(
    buildCompactFields({
      fileName: "golden-hour.png",
      isEditing: false,
      onCommitFileName: (value) => commits.push(value),
    }),
  );
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(view.queryByText("image/png")).toBeNull();
});

test("an unsaved rename draft survives layout rotation and late preview arrival", () => {
  const commits: string[] = [];
  const onCommitFileName = (value: string) => commits.push(value);
  const build = (
    overrides: Partial<Parameters<typeof FileDocumentFields>[0]>,
  ) => buildCompactFields({ isEditing: true, onCommitFileName, ...overrides });
  const view = render(build({ compactLayout: true, filePreview: null }));

  // Start renaming before the preview bytes finish arriving.
  const initialInput = view.getByLabelText("File Name") as HTMLInputElement;
  fireEvent.change(initialInput, { target: { value: "holiday-sunset.png" } });
  expect(initialInput.value).toBe("holiday-sunset.png");

  // Preview bytes arrive mid-edit, then phone rotates past 760px.
  view.rerender(build({ compactLayout: true }));
  expect((view.getByLabelText("File Name") as HTMLInputElement).value).toBe(
    "holiday-sunset.png",
  );
  view.rerender(build({ compactLayout: false }));
  expect((view.getByLabelText("File Name") as HTMLInputElement).value).toBe(
    "holiday-sunset.png",
  );

  // Tapping Done after a layout remount (no blur fired) commits once.
  view.rerender(build({ compactLayout: false, isEditing: false }));
  expect(commits).toEqual(["holiday-sunset.png"]);

  // A blur followed by Done commits exactly once (no double commit).
  commits.length = 0;
  view.rerender(build({ compactLayout: true, fileName: "holiday-sunset.png" }));
  const nextInput = view.getByLabelText("File Name") as HTMLInputElement;
  fireEvent.change(nextInput, { target: { value: "final-sunset.png" } });
  fireEvent.blur(nextInput);
  view.rerender(
    build({
      compactLayout: true,
      fileName: "holiday-sunset.png",
      isEditing: false,
    }),
  );
  expect(commits).toEqual(["final-sunset.png"]);
});

test("manually expanded compact details stay open after editing and collapse on document switch", () => {
  const first = {} as DocumentStore;
  const second = {} as DocumentStore;
  const renderIn = (
    store: DocumentStore,
    overrides?: Partial<Parameters<typeof FileDocumentFields>[0]>,
  ) => (
    <DocumentContext.Provider value={store}>
      {buildCompactFields(overrides)}
    </DocumentContext.Provider>
  );
  const view = render(renderIn(first));
  const toggle = view.getByRole("button", { name: /Details/u });
  fireEvent.click(toggle);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");

  // Entering and leaving edit keeps a manually opened drawer open.
  view.rerender(renderIn(first, { isEditing: true }));
  view.rerender(renderIn(first, { isEditing: false }));
  expect(toggle.getAttribute("aria-expanded")).toBe("true");

  // Switching to another document resets the drawer to collapsed.
  view.rerender(renderIn(second, { fileName: "other.png" }));
  expect(
    view
      .getByRole("button", { name: /Details/u })
      .getAttribute("aria-expanded"),
  ).toBe("false");
  expect(view.queryByText("image/png")).toBeNull();
});

test("notices and retry download stay visible while compact details are collapsed", () => {
  let retries = 0;
  const view = render(
    buildCompactFields({
      attachmentNotice: FILE_DOCUMENT_ATTACHMENT_NOTICES.unavailable,
      downloadError: "Couldn't download this file.",
      onRetryDownload: () => {
        retries += 1;
      },
    }),
  );

  expect(
    view
      .getByRole("button", { name: /Details/u })
      .getAttribute("aria-expanded"),
  ).toBe("false");
  expect(
    view.getByText(FILE_DOCUMENT_ATTACHMENT_NOTICES.unavailable),
  ).toBeTruthy();
  expect(view.getByText("Couldn't download this file.")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Retry Download" }));
  expect(retries).toBe(1);
});

test("compact file without a preview shows inline metadata directly instead of an empty screen", () => {
  const view = render(
    buildCompactFields({
      fileName: "archive.zip",
      filePreview: null,
      pdfPreview: null,
      readFields: [
        { label: "File Type", value: "application/zip" },
        { label: "Size", value: "12.4 MB" },
      ],
    }),
  );

  expect(
    view.container.querySelector(".file-document-fields--compact-no-preview"),
  ).toBeTruthy();
  expect(view.queryByRole("button", { name: /Details/u })).toBeNull();
  expect(view.getByText("archive.zip")).toBeTruthy();
  expect(view.getByText("application/zip")).toBeTruthy();
  expect(view.getByText("12.4 MB")).toBeTruthy();
});

test("FileDocument exposes DOM Find only for text previews, not photos", async () => {
  const bytes = new TextEncoder().encode("hello searchable text");
  const blobStore = {
    deleteBytes: async () => undefined,
    openByteSource: async () => ({
      byteLength: bytes.byteLength,
      read: async () => bytes,
    }),
    readBytes: async () => bytes,
    writeByteSource: async () => undefined,
    writeBytes: async () => undefined,
  };
  const runtimeSpy = spyOn(Sdk, "useTearleadsRuntime").mockReturnValue({
    infra: { blobStore },
    util: { logError: () => undefined },
  } as unknown as ReturnType<typeof Sdk.useTearleadsRuntime>);
  restorers.push(() => runtimeSpy.mockRestore());

  const renderDoc = (attachment: DocumentAttachment) => {
    const mimeType = attachment.mimeType ?? "";
    const snapshot: DocumentSnapshot = {
      attachments: [attachment],
      attachmentStatusBySlotId: {},
      attachmentStorageKeyBySlotId: { [attachment.slotId]: "local-key" },
      canAttach: true,
      canWrite: true,
      currentAuthorId: "user-1",
      documentId: null,
      documentKind: mimeType.startsWith("image/") ? "image" : "generic_file",
      effectiveAccessLevel: "admin",
      fieldValidationIssues: [],
      icon: null,
      ready: true,
      rows: [],
      structuredFields: {
        byteLength: String(attachment.byteLength),
        fileName: attachment.name,
        mimeType,
      },
      syncing: false,
      text: "",
      title: attachment.name,
    };
    const store = {
      getSnapshot: () => snapshot,
      subscribe: () => () => undefined,
    } as unknown as DocumentStore;
    return render(
      <WindowMenuProvider>
        <WindowToolBar />
        <DocumentContext.Provider value={store}>
          <FileDocument title="File" />
        </DocumentContext.Provider>
      </WindowMenuProvider>,
    );
  };

  // A photo carries no DOM-searchable prose and must not register Find.
  const photoView = renderDoc(photoAttachment);
  await waitFor(() =>
    expect(photoView.getByRole("button", { name: "Download" })).toBeTruthy(),
  );
  expect(photoView.queryByRole("button", { name: "Find" })).toBeNull();
  cleanup();

  // A text preview registers DOM Find so the user can search its text.
  const textView = renderDoc(
    makeAttachment(
      "text-slot",
      "notes.txt",
      "text/plain",
      bytes.byteLength,
      "4",
    ),
  );
  await waitFor(() =>
    expect(textView.getByRole("button", { name: "Find" })).toBeTruthy(),
  );
});
