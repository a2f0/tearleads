import {
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  spyOn,
  test,
} from "bun:test";
import { AUTOMATIC_BLOB_PREVIEW_MAX_BYTES } from "@tearleads/app-domain/document-types/shared/documentAttachmentUtils";
import type {
  BlobBytes,
  BlobInfo,
  BlobStore,
  DocumentAttachment,
  DocumentSnapshot,
  DocumentStore,
} from "@tearleads/client-sdk";
import { WindowMenuProvider } from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { createRef, type ReactElement } from "react";
import { createStubBackgroundAudioPlayer } from "../../../../../test/helpers/backgroundAudioPlayerStub";
import { RoutedBlobBrowser } from "../../../../../test/helpers/explorer/blobBrowserRenderFixtures";
import { createHostConfigForTest } from "../../../../../test/helpers/testHostConfig";
import { NoteEditorFields } from "../../../../document-types/note/NoteEditorFields";
import { FileDocument } from "../../../../document-types/shared/file/FileDocument";
import type { FilePreviewKind } from "../../../../document-types/shared/file/filePreviewKind";
import { useAttachmentImageUrls } from "../../../../document-types/shared/useAttachmentImageUrls";
import { AppHostConfigProvider } from "../../../../providers/host/AppHostConfigProvider";
import { LogProvider } from "../../../../providers/logging/LogProvider";
import * as Sdk from "../../../../providers/sdk/TearleadsProvider";
import { DocumentContext } from "../../../../stores/documents/DocumentsProvider";

/*
 * A file previews alike wherever it is opened: in the Blob Browser, as a file
 * document, and as a note's attachment. Each case opens one file in all three
 * and reads the preview off the page, so a screen that stops drawing a kind, or
 * starts drawing one the others lack, fails here.
 */

const SLOT_ID = "file";
const STORAGE_KEY = "storage-file";
const STORAGE_KEYS = { [SLOT_ID]: STORAGE_KEY };
const BYTES = new TextEncoder().encode("<feed/>") as BlobBytes;
const noop = () => undefined;

// Keyed by kind, so a new one does not compile until it has a sample.
const MIME_TYPE_BY_KIND: Readonly<Record<FilePreviewKind, string>> = {
  audio: "audio/wav",
  image: "image/png",
  pdf: "application/pdf",
  text: "application/xml",
  video: "video/mp4",
};
const SAMPLES = Object.entries(MIME_TYPE_BY_KIND) as ReadonlyArray<
  [FilePreviewKind, string]
>;
const PREVIEW_SELECTORS: Readonly<Record<FilePreviewKind, string>> = {
  audio: "audio",
  image: "img",
  pdf: ".file-document-pdf-widget",
  text: ".text-preview",
  video: "video",
};

interface OpenedFile {
  readonly attachments: ReadonlyArray<DocumentAttachment>;
  readonly blob: BlobInfo;
  readonly blobStore: BlobStore;
}

let reads = 0;
let blobStore: BlobStore;
let restoreRuntime: () => void = noop;

function createBlobStore(byteLength: number): BlobStore {
  const read = async () => {
    reads += 1;
    return BYTES;
  };
  return {
    deleteBytes: async () => undefined,
    openByteSource: async () => ({ byteLength, read }),
    readBytes: read,
    writeByteSource: async () => undefined,
    writeBytes: async () => undefined,
  };
}

function openedFile(mimeType: string, byteLength: number): OpenedFile {
  blobStore = createBlobStore(byteLength);
  return {
    attachments: [
      {
        byteLength,
        contentSha256: "1".repeat(64),
        mimeType,
        name: "sample",
        slotId: SLOT_ID,
      },
    ],
    blob: {
      blobId: "blob-file",
      byteLength,
      createdAt: null,
      documentCount: 1,
      key: "blob:blob-file",
      mimeType,
      name: "sample",
      organizationId: null,
      referenceCount: 0,
      references: [],
      storageKey: STORAGE_KEY,
      updatedAt: null,
    },
    blobStore,
  };
}

function blobBrowser({ blob, blobStore }: OpenedFile): ReactElement {
  return (
    <RoutedBlobBrowser
      blobStore={blobStore}
      loadBlobInfo={async () => ({ rows: [blob], totalCount: 1 })}
      nodes={[]}
      online={true}
      onCancelBlobPick={noop}
      openDocumentInfoRoute={noop}
      route={{ blobId: blob.blobId, storageKey: null }}
      selectDocumentProjection={noop}
    />
  );
}

function fileDocument({ attachments }: OpenedFile): ReactElement {
  const snapshot: DocumentSnapshot = {
    attachments,
    attachmentStatusBySlotId: {},
    attachmentStorageKeyBySlotId: STORAGE_KEYS,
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
    structuredFields: { fileName: "sample" },
    syncing: false,
    text: "",
    title: "sample",
  };
  const store = {
    getSnapshot: () => snapshot,
    subscribe: () => noop,
  } as unknown as DocumentStore;
  return (
    <DocumentContext.Provider value={store}>
      <FileDocument title="File" />
    </DocumentContext.Provider>
  );
}

function NoteWithAttachment({ attachments, blobStore }: OpenedFile) {
  const imageUrlBySlotId = useAttachmentImageUrls(
    attachments,
    STORAGE_KEYS,
    blobStore,
  );
  return (
    <NoteEditorFields
      attachments={attachments}
      attachmentStatusBySlotId={{}}
      attachmentStorageKeyBySlotId={STORAGE_KEYS}
      canAttach={true}
      dragActive={false}
      fileInputId="note-file-input"
      fileInputRef={createRef<HTMLInputElement>()}
      handleDownloadAttachment={noop}
      handleDragEnter={noop}
      handleDragLeave={noop}
      handleDragOver={noop}
      handleDrop={noop}
      handleRemoveAttachment={noop}
      handleSelectedFiles={noop}
      imageUrlBySlotId={imageUrlBySlotId}
      ready={true}
      readOnly={false}
      setText={noop}
      syncing={false}
      text=""
    />
  );
}

const SCREENS = [
  {
    name: "Blob Browser",
    noPreview: /No inline preview for this blob/,
    tooLarge: /No inline preview for this blob/,
    preview: ".explorer-blob-preview-frame",
    render: blobBrowser,
  },
  {
    name: "file document",
    noPreview: /File Name/,
    // Only a PDF has a panel to say so; other files show their details alone.
    tooLarge: /File Name|over 5 MiB/,
    preview: ".file-document-preview-frame",
    render: fileDocument,
  },
  {
    name: "note attachment",
    noPreview: /No preview available for this file type/,
    tooLarge: /over (the )?5 MiB/,
    preview: "[role='dialog']",
    render: (file: OpenedFile) => <NoteWithAttachment {...file} />,
  },
] as const;
type Screen = (typeof SCREENS)[number];

/** The kinds of preview on the page: at most one, or none for a plain file. */
function shownKinds(screen: Screen): string[] {
  return SAMPLES.filter(([kind]) =>
    document.querySelector(`${screen.preview} ${PREVIEW_SELECTORS[kind]}`),
  ).map(([kind]) => kind);
}

function open(screen: Screen, file: OpenedFile) {
  const view = render(
    <LogProvider>
      <WindowMenuProvider>{screen.render(file)}</WindowMenuProvider>
    </LogProvider>,
  );
  const tile = view.queryByRole("button", { name: "Open sample" });
  if (tile) fireEvent.click(tile);
  return view;
}

// Warm the lazy PdfInlineViewer + pdfjs-dist chunk outside waitFor's 1000ms
// budget so cold dynamic-import evaluation under CI load cannot time out the
// first PDF preview test.
beforeAll(async () => {
  await import("../../../../document-types/shared/file/PdfInlineViewer");
});

beforeEach(() => {
  reads = 0;
  const runtime = spyOn(Sdk, "useTearleadsRuntime").mockImplementation(
    () =>
      ({
        infra: { blobStore },
        util: { logError: noop },
      }) as unknown as ReturnType<typeof Sdk.useTearleadsRuntime>,
  );
  restoreRuntime = () => runtime.mockRestore();
});
afterEach(() => {
  cleanup();
  restoreRuntime();
});

for (const screen of SCREENS) {
  test.each(SAMPLES)(`${screen.name} previews %s`, async (kind, mimeType) => {
    open(screen, openedFile(mimeType, BYTES.byteLength));

    await waitFor(() => expect(shownKinds(screen)).toEqual([kind]));
  });

  test(`${screen.name} has no preview for another type`, async () => {
    const view = open(screen, openedFile("application/zip", BYTES.byteLength));

    await view.findByText(screen.noPreview);
    expect(shownKinds(screen)).toEqual([]);
  });

  test.each(SAMPLES)(
    `${screen.name} leaves a large %s file unread`,
    async (_kind, mimeType) => {
      const file = openedFile(mimeType, AUTOMATIC_BLOB_PREVIEW_MAX_BYTES + 1);
      const view = open(screen, file);

      // A file document shows its details at once, so wait out any load too.
      await waitFor(() => {
        expect(view.queryAllByText(screen.tooLarge).length).toBeGreaterThan(0);
        expect(view.queryAllByText(/^Loading/)).toEqual([]);
      });
      expect(shownKinds(screen)).toEqual([]);
      expect(reads).toBe(0);
    },
  );
}

test("Blob Browser defers reading audio bytes when a native background audio player is configured", async () => {
  const file = openedFile("audio/mpeg", BYTES.byteLength);
  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    backgroundAudioPlayer: createStubBackgroundAudioPlayer(),
    wsUrl: "ws://localhost:3001/events",
  });
  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <LogProvider>
        <WindowMenuProvider>{blobBrowser(file)}</WindowMenuProvider>
      </LogProvider>
    </AppHostConfigProvider>,
  );

  await view.findByRole("button", { name: "Play sample" });
  expect(reads).toBe(0);
});
