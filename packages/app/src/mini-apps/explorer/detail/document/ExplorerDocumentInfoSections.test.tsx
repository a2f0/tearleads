import { afterEach, expect, test } from "bun:test";
import type { DocumentInfo } from "@tearleads/client-sdk";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { createElement } from "react";
import {
  getFoldedSecondaryTexts,
  mockPhoneRoutedLayout,
} from "../../../../../test/helpers/compactTableFold";
import { renderInfoPage } from "../../../../../test/helpers/explorer/infoPage";
import { readKeyValueRows } from "../../../../../test/helpers/keyValueRows";
import { emptyDocumentInfo } from "../../../../stores/explorer/documentInfoLocal";
import { formatByteLength } from "../../../../utils/formatByteLength";
import { formatMiniAppDateTime } from "../../../../utils/formatMiniAppDate";
import { EXPLORER_LABELS } from "../../labels";
import type { ExplorerInfoPlace } from "../../model/explorerInfoPlace";
import { ExplorerDocumentInfoAttachmentsSection } from "./ExplorerDocumentInfoAttachmentsSection";
import { ExplorerDocumentInfoGeneralSection } from "./ExplorerDocumentInfoGeneralSections";
import {
  createDocumentInfo,
  createLocalAttachment,
  createRemoteInfo,
} from "./ExplorerDocumentInfoSections.testFixtures";
import { ExplorerDocumentInfoSecurityTab } from "./ExplorerDocumentInfoSecuritySections";

const originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
  Navigator.prototype,
  "clipboard",
);

afterEach(() => {
  cleanup();
  if (originalClipboardDescriptor) {
    Object.defineProperty(
      Navigator.prototype,
      "clipboard",
      originalClipboardDescriptor,
    );
  } else {
    Reflect.deleteProperty(Navigator.prototype, "clipboard");
  }
});

function renderAttachments(
  documentInfo: DocumentInfo,
  openBlobBrowserRoute: Parameters<
    typeof ExplorerDocumentInfoAttachmentsSection
  >[0]["openBlobBrowserRoute"] = () => undefined,
  initialPlace?: ExplorerInfoPlace,
  onMove?: (place: ExplorerInfoPlace) => void,
) {
  return renderInfoPage(
    createElement(ExplorerDocumentInfoAttachmentsSection, {
      documentInfo,
      openBlobBrowserRoute,
    }),
    initialPlace,
    onMove,
  );
}

test("a linked attachment that a document never uploaded lacks shows the list", () => {
  const places: ExplorerInfoPlace[] = [];
  const info = createDocumentInfo({
    attachments: [createLocalAttachment()],
    remoteInfo: null,
  });
  const open = (documentInfo: DocumentInfo) =>
    renderAttachments(
      documentInfo,
      undefined,
      { rowKey: "gone", tab: "blobs" },
      (place) => places.push(place),
    );

  // Uploaded, it may hold attachments this device has not heard of.
  const uploaded = open(info);
  expect(
    uploaded.getByText(EXPLORER_LABELS.infoRowDetailNotLoaded),
  ).toBeTruthy();
  expect(places).toEqual([]);
  uploaded.unmount();

  const local = open({ ...info, local: { ...info.local, documentId: null } });
  expect(places).toEqual([{ rowKey: null, tab: "blobs" }]);
  expect(local.queryByText(EXPLORER_LABELS.infoRowDetailNotLoaded)).toBeNull();
});

test("a linked attachment waits for the document's record to be read", () => {
  const places: ExplorerInfoPlace[] = [];
  const attachment = createLocalAttachment();
  renderAttachments(
    emptyDocumentInfo("local-1"),
    undefined,
    {
      rowKey: `${attachment.slotId}:${attachment.storageKey}`,
      tab: "blobs",
    },
    (place) => places.push(place),
  );
  expect(places).toEqual([]);
});

test("document info attachment rows merge matching local and remote bindings", () => {
  const view = renderAttachments(
    createDocumentInfo({
      attachments: [
        createLocalAttachment(),
        createLocalAttachment({
          blobId: "blob-2",
          byteLength: 24,
          mimeType: "image/jpeg",
          slotId: "slot-2",
          storageKey: "storage-2",
          updatedAt: "2026-06-20T10:01:00.000Z",
        }),
      ],
      remoteInfo: createRemoteInfo([
        { bindingId: "binding-1", blobId: "blob-1", slotId: "slot-1" },
        { bindingId: "binding-2", blobId: "blob-2", slotId: "slot-2" },
      ]),
    }),
  );

  expect(view.container.querySelectorAll("tbody tr")).toHaveLength(2);
  expect(view.getAllByText("local + remote")).toHaveLength(2);
  expect(view.queryByText(/^remote$/)).toBeNull();
});

test("document info attachment rows keep unmatched remote bindings visible", () => {
  const view = renderAttachments(
    createDocumentInfo({
      attachments: [createLocalAttachment({ blobId: "blob-local" })],
      remoteInfo: createRemoteInfo([
        {
          bindingId: "binding-remote",
          blobId: "blob-remote",
          slotId: "slot-1",
        },
      ]),
    }),
  );

  expect(view.container.querySelectorAll("tbody tr")).toHaveLength(2);
  expect(view.getByText(/^local$/)).toBeTruthy();
  expect(view.getByText(/^remote$/)).toBeTruthy();
});

test("document info attachment rows match duplicate bindings one-to-one", () => {
  const view = renderAttachments(
    createDocumentInfo({
      attachments: [
        createLocalAttachment(),
        createLocalAttachment({
          byteLength: 24,
          storageKey: "storage-2",
          updatedAt: "2026-06-20T10:01:00.000Z",
        }),
      ],
      remoteInfo: createRemoteInfo([
        { bindingId: "binding-1", blobId: "blob-1", slotId: "slot-1" },
        { bindingId: "binding-2", blobId: "blob-1", slotId: "slot-1" },
        { bindingId: "binding-3", blobId: "blob-1", slotId: "slot-1" },
      ]),
    }),
  );

  expect(view.container.querySelectorAll("tbody tr")).toHaveLength(3);
  expect(view.getAllByText("local + remote")).toHaveLength(2);
  expect(view.getByText(/^remote$/)).toBeTruthy();
});

test("folded attachment rows keep state, size, and time, and open the slot, blob, and blob browser", () => {
  const restoreLayout = mockPhoneRoutedLayout();
  const opened: Array<{ blobId?: string | null | undefined }> = [];
  const updatedAt = "2026-06-20T10:00:00.000Z";
  try {
    const view = renderAttachments(
      createDocumentInfo({
        attachments: [
          createLocalAttachment({
            blobId: "blob-local",
            name: "photo.png",
            updatedAt,
          }),
        ],
        remoteInfo: null,
      }),
      (input) => {
        opened.push({ blobId: input?.blobId });
      },
    );
    const table = view.getByRole("table", {
      name: EXPLORER_LABELS.documentInfoAttachmentsHeading,
    });

    expect(table.querySelectorAll("thead th")).toHaveLength(1);
    const details = [
      "local",
      formatByteLength(12),
      formatMiniAppDateTime(updatedAt),
    ].join(" · ");
    expect(getFoldedSecondaryTexts(table)).toEqual([
      [
        `${EXPLORER_LABELS.documentInfoAttachmentKindColumn} · ${EXPLORER_LABELS.documentInfoAttachmentSizeColumn} · ${EXPLORER_LABELS.documentInfoAttachmentTimeColumn}: ${details}`,
      ],
    ]);

    // The folded row has no room for the slot and blob ids, so two
    // attachments that differ only by slot would read the same.
    expect(table.textContent).not.toContain("slot-1");
    fireEvent.click(within(table).getByRole("button", { name: "photo.png" }));
    expect(opened).toEqual([]);

    const detail = view.getByRole("region", {
      name: EXPLORER_LABELS.infoRowDetailAttachmentTitle,
    });
    expect(readKeyValueRows(detail)).toEqual({
      [EXPLORER_LABELS.documentInfoAttachmentNameColumn]: "photo.png",
      [EXPLORER_LABELS.documentInfoAttachmentKindColumn]: "local",
      [EXPLORER_LABELS.documentInfoAttachmentSlotColumn]: "slot-1",
      [EXPLORER_LABELS.documentInfoAttachmentBlobColumn]: "blob-local",
      [EXPLORER_LABELS.infoRowDetailStorageKeyRow]: "storage-1",
      [EXPLORER_LABELS.infoRowDetailBindingRow]: "-",
      [EXPLORER_LABELS.documentInfoAttachmentSizeColumn]: formatByteLength(12),
      [EXPLORER_LABELS.documentInfoAttachmentTimeColumn]: `${formatMiniAppDateTime(updatedAt)} (${updatedAt})`,
    });

    // Folded there is no Blob column: the detail leads to the blob browser.
    fireEvent.click(
      within(detail).getByRole("button", {
        name: EXPLORER_LABELS.infoRowDetailOpenBlobAction,
      }),
    );
    expect(opened).toEqual([{ blobId: "blob-local" }]);
  } finally {
    restoreLayout();
  }
});

// A shortened id keeps its full form only for the copy: a touch screen never
// shows the tooltip, so tapping the value is the one way to reach it.
test("document info copies the full id behind a shortened value", async () => {
  const copied: string[] = [];
  Object.defineProperty(Navigator.prototype, "clipboard", {
    configurable: true,
    get: () => ({
      writeText: (value: string) => {
        copied.push(value);
        return Promise.resolve();
      },
    }),
  });
  const localId = "1f8b3134-e5a6-4b4f-9c3d-2a6155a6aa01";
  const view = renderInfoPage(
    createElement(ExplorerDocumentInfoGeneralSection, {
      containerName: "Container",
      documentInfo: createDocumentInfo({
        attachments: [],
        remoteInfo: createRemoteInfo([]),
      }),
      localId,
    }),
  );

  const value = view.getByRole("button", { name: "Copy Local ID" });
  expect(value.textContent).toBe("1f8b3134-e...a6aa01");
  fireEvent.click(value);

  expect(copied).toEqual([localId]);
  await waitFor(() => {
    expect(value.getAttribute("title")).toBe("Copied to clipboard");
  });
});

function documentInfo(local: Partial<DocumentInfo["local"]>): DocumentInfo {
  const info = createDocumentInfo({ attachments: [], remoteInfo: null });
  return { ...info, local: { ...info.local, ...local } };
}

function securityRows(local: Partial<DocumentInfo["local"]>) {
  const view = renderInfoPage(
    <ExplorerDocumentInfoSecurityTab documentInfo={documentInfo(local)} />,
  );
  return readKeyValueRows(view.container);
}

// The whole list, so that a line which nothing is stored for cannot come back.
test("local security shows the values that this device holds", () => {
  expect(
    securityRows({
      accessEpoch: 3,
      accessStateHash: "state-hash",
      lastCommitLsn: "0/7",
    }),
  ).toEqual({
    [EXPLORER_LABELS.documentInfoAccessEpochRow]: "3",
    [EXPLORER_LABELS.documentInfoAccessStateHashRow]: "state-hash",
    [EXPLORER_LABELS.documentInfoLastCommitRow]: "0/7",
  });
});

test("local security leaves a value empty that this device does not hold", () => {
  expect(
    securityRows({
      accessEpoch: null,
      accessStateHash: null,
      lastCommitLsn: null,
    }),
  ).toEqual({
    [EXPLORER_LABELS.documentInfoAccessEpochRow]: "-",
    [EXPLORER_LABELS.documentInfoAccessStateHashRow]: "-",
    [EXPLORER_LABELS.documentInfoLastCommitRow]: "-",
  });
});

test("a document says how many updates have reused this device's peer", () => {
  for (const [peerPreemptionCount, shown] of [
    [0, undefined],
    [2, "2"],
  ] as const) {
    const { container, unmount } = renderInfoPage(
      <ExplorerDocumentInfoGeneralSection
        containerName="Folder"
        documentInfo={documentInfo({ peerPreemptionCount })}
        localId="local-document-1"
      />,
    );
    expect(
      readKeyValueRows(container)[
        EXPLORER_LABELS.documentInfoPeerPreemptionsRow
      ],
    ).toBe(shown);
    unmount();
  }
});

test("attachment detail and history show verified uploader, binder, device label, and detach provenance", () => {
  const resolveUser = (userId: string | null | undefined) =>
    userId === "user-alice" ? "Alice" : userId === "user-bob" ? "Bob" : null;
  const info = createDocumentInfo({
    attachments: [
      createLocalAttachment({
        binderDeviceId: "dev-bob",
        binderDeviceLabel: "Bob Laptop",
        binderKeyFingerprint: "fp-bob",
        binderSignedAt: "2026-06-20T10:02:00.000Z",
        binderUserId: "user-bob",
        bindingId: "binding-2",
        blobId: "blob-1",
        name: "photo.png",
        previousBindingId: "binding-1",
        uploaderDeviceId: "dev-alice",
        uploaderDeviceLabel: "Alice Phone",
        uploaderKeyFingerprint: "fp-alice",
        uploaderSignedAt: "2026-06-20T10:01:00.000Z",
        uploaderUserId: "user-alice",
      }),
    ],
    attribution: {
      attachmentEvents: [
        {
          binderDeviceId: "dev-bob",
          binderDeviceLabel: "Bob Laptop",
          binderKeyFingerprint: "fp-bob",
          binderSignedAt: "2026-06-20T10:02:00.000Z",
          binderUserId: "user-bob",
          bindingId: "binding-2",
          blobId: "blob-1",
          documentId: "doc-1",
          documentManifestHash: "dmh-1",
          eventHash: "aev-bind",
          eventType: "attachment.bind",
          localId: "local-document-1",
          previousBindingId: "binding-1",
          slotId: "slot-1",
          transparencyLeafIndex: null,
          transparencyLogId: null,
          transparencyTreeSize: null,
          uploaderDeviceId: "dev-alice",
          uploaderDeviceLabel: "Alice Phone",
          uploaderKeyFingerprint: "fp-alice",
          uploaderSignedAt: "2026-06-20T10:01:00.000Z",
          uploaderUserId: "user-alice",
          writeHeaderHash: "wh-1",
        },
      ],
      blameRanges: null,
      characterBlame: null,
      contributors: [],
      fieldBlame: null,
      spans: [],
    },
    remoteInfo: null,
  });

  const view = renderInfoPage(
    createElement(ExplorerDocumentInfoAttachmentsSection, {
      attributionUserLabelResolver: resolveUser,
      documentInfo: info,
      openBlobBrowserRoute: () => undefined,
    }),
  );

  expect(
    view.getByRole("heading", {
      name: EXPLORER_LABELS.documentInfoAttachmentHistoryHeading,
    }),
  ).toBeTruthy();
  expect(view.getByText(/Bound by Bob · Bob Laptop/u)).toBeTruthy();
  expect(view.getByText(/Uploaded by Alice · Alice Phone/u)).toBeTruthy();

  fireEvent.click(view.getByRole("button", { name: "photo.png" }));
  const detail = view.getByRole("region", {
    name: EXPLORER_LABELS.infoRowDetailAttachmentTitle,
  });
  const rows = readKeyValueRows(detail);
  expect(rows[EXPLORER_LABELS.infoRowDetailUploadedByRow]).toBe("Alice");
  expect(rows[EXPLORER_LABELS.infoRowDetailUploadedDeviceRow]).toBe(
    "Alice Phone (dev-alice)",
  );
  expect(rows[EXPLORER_LABELS.infoRowDetailBoundByRow]).toBe("Bob");
  expect(rows[EXPLORER_LABELS.infoRowDetailBoundDeviceRow]).toBe(
    "Bob Laptop (dev-bob)",
  );
  expect(rows[EXPLORER_LABELS.infoRowDetailReplacesBindingRow]).toBe(
    "binding-1",
  );
});
