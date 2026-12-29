import { afterEach, expect, mock, test } from "bun:test";
import type {
  DocumentInfo,
  DocumentVerifiedAttributionSpan,
} from "@tearleads/client-sdk";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { renderInfoPage } from "../../../../../test/helpers/explorer/infoPage";
import { readKeyValueRows } from "../../../../../test/helpers/keyValueRows";
import { formatMiniAppDateTimeSeconds } from "../../../../utils/formatMiniAppDate";
import { EXPLORER_LABELS } from "../../labels";
import { ExplorerDocumentInfoAttributionSections } from "./ExplorerDocumentInfoAttributionSections";
import {
  createAttributionDetails,
  createDocumentInfo as createBaseDocumentInfo,
  createRemoteInfoWith,
  verifiedAttributionSpan,
} from "./ExplorerDocumentInfoSections.testFixtures";

afterEach(() => cleanup());

function createDocumentInfo(input?: {
  documentId?: string | null | undefined;
  localId?: string | undefined;
  localOnly?: boolean | undefined;
  spans?: ReadonlyArray<DocumentVerifiedAttributionSpan> | undefined;
}): DocumentInfo {
  const spans =
    input?.spans !== undefined ? [...input.spans] : [verifiedAttributionSpan];
  return createBaseDocumentInfo({
    attribution: createAttributionDetails({ spans }),
    local: {
      ...(input?.documentId !== undefined
        ? { documentId: input.documentId }
        : input?.localOnly
          ? { documentId: null }
          : {}),
      ...(input?.localId !== undefined ? { localId: input.localId } : {}),
    },
    remoteInfo: input?.localOnly ? null : createRemoteInfoWith(),
  });
}

type EditRangesProps = Omit<
  Parameters<typeof ExplorerDocumentInfoAttributionSections>[0],
  "showDocumentEditRanges"
>;

function attributionTab(props: EditRangesProps) {
  return createElement(ExplorerDocumentInfoAttributionSections, {
    ...props,
    showDocumentEditRanges: true,
  });
}

function renderEditRanges(
  props: EditRangesProps,
  rowKey: string | null = null,
) {
  return renderInfoPage(attributionTab(props), { rowKey, tab: "attribution" });
}

function expandEditRanges(view: ReturnType<typeof renderEditRanges>) {
  fireEvent.click(view.getByRole("button", { name: "Show edit ranges" }));
}

test("expands local SQLite spans and shows both direct and local_uncommitted authority", async () => {
  const view = renderEditRanges({
    attributionUserLabelResolver: (userId) =>
      userId === "writer-1" ? "Countess" : null,
    documentInfo: createDocumentInfo({
      spans: [
        {
          ...verifiedAttributionSpan,
          endCounter: 5,
          updateId: "update-aaaa",
        },
        {
          ...verifiedAttributionSpan,
          authorityKind: "local_uncommitted",
          endCounter: 3,
          peerId: "peer-2",
          receiveOrder: 0,
          serverCreatedAt: "",
          updateId: "update-local",
          writerKeyFingerprint: "fingerprint-2",
          writerUserId: "writer-2",
        },
      ],
    }),
  });

  expect(view.container.querySelector("table")).toBeNull();
  expandEditRanges(view);

  expect(view.container.querySelectorAll("tbody tr")).toHaveLength(2);
  expect(view.getByText("0–5")).toBeTruthy();
  expect(view.getByText("5")).toBeTruthy();
  expect(view.getByText("Direct")).toBeTruthy();
  expect(
    view.getByText(
      EXPLORER_LABELS.documentInfoEditRangeAuthorityLocalUncommitted,
    ),
  ).toBeTruthy();
  expect(view.getByText("Countess")).toBeTruthy();
  expect(view.getByText("update-aaaa").getAttribute("title")).toBe(
    "update-aaaa",
  );
  expect(view.getByText("update-local")).toBeTruthy();
});

test("collapses when switching to a different document", async () => {
  const view = renderEditRanges({
    documentInfo: createDocumentInfo({
      documentId: "document-1",
      spans: [{ ...verifiedAttributionSpan, updateId: "update-1" }],
    }),
  });

  expandEditRanges(view);
  expect(view.getByText("update-1")).toBeTruthy();

  view.rerender(
    attributionTab({
      documentInfo: createDocumentInfo({
        documentId: "document-2",
        spans: [{ ...verifiedAttributionSpan, updateId: "update-2" }],
      }),
    }),
  );

  await waitFor(() =>
    expect(view.getByRole("button", { name: "Show edit ranges" })).toBeTruthy(),
  );
  expect(view.container.querySelector("table")).toBeNull();
});

test("is hidden when there are no attribution spans", () => {
  const view = renderEditRanges({
    documentInfo: createDocumentInfo({ spans: [] }),
  });

  expect(view.queryByRole("button", { name: "Show edit ranges" })).toBeNull();
});

test("hydrates profile names for span writers, including offline/local-only documents", async () => {
  const requestHydration = mock(() => undefined);
  const view = renderEditRanges({
    documentInfo: createDocumentInfo({
      localId: "local-doc-9",
      localOnly: true,
      spans: [{ ...verifiedAttributionSpan, updateId: "local-span" }],
    }),
    requestAttributionProfileHydration: requestHydration,
  });

  await waitFor(() =>
    expect(requestHydration).toHaveBeenCalledWith({
      contributorUserIds: ["writer-1"],
      documentId: "local-doc-9",
    }),
  );
  expect(view.getByRole("button", { name: "Show edit ranges" })).toBeTruthy();
});

// Ids long enough that the table has to shorten them.
const EDIT_RANGE: DocumentVerifiedAttributionSpan = {
  ...verifiedAttributionSpan,
  endCounter: 9,
  peerId: "peer-0123456789-abcdefghij",
  startCounter: 4,
  updateId: "update-0123456789-abcdefghij",
  writerKeyFingerprint: "fingerprint-0123456789-abcdefghij",
};
const EDIT_RANGE_KEY = `${EDIT_RANGE.updateId}:${EDIT_RANGE.peerId}:4:9`;

function editRangeDetail(view: ReturnType<typeof renderEditRanges>) {
  return view.queryByRole("region", {
    name: EXPLORER_LABELS.infoRowDetailEditRangeTitle,
  });
}

test("an edit range opens in place of the tab, its ids whole", () => {
  const view = renderEditRanges({
    attributionUserLabelResolver: () => "Countess",
    documentInfo: createDocumentInfo({ spans: [EDIT_RANGE] }),
  });
  expandEditRanges(view);
  const row = view.container.querySelector("tbody tr");
  if (!row) {
    throw new Error("Expected the edit range's row.");
  }
  expect(row.textContent).not.toContain(EDIT_RANGE.updateId);
  fireEvent.click(row);

  const detail = editRangeDetail(view);
  if (!detail) {
    throw new Error("Expected the open edit range.");
  }
  expect(view.queryByRole("dialog")).toBeNull();
  expect(view.container.querySelector("table")).toBeNull();
  expect(readKeyValueRows(detail)).toEqual({
    [EXPLORER_LABELS.documentInfoEditRangeWriterColumn]: "Countess",
    [EXPLORER_LABELS.infoRowDetailWriterUserIdRow]: "writer-1",
    [EXPLORER_LABELS.infoRowDetailWriterKeyRow]:
      EDIT_RANGE.writerKeyFingerprint,
    [EXPLORER_LABELS.documentInfoEditRangePeerColumn]: EDIT_RANGE.peerId,
    [EXPLORER_LABELS.documentInfoEditRangeRangeColumn]: "4–9",
    [EXPLORER_LABELS.documentInfoEditRangeOpsColumn]: "5",
    [EXPLORER_LABELS.documentInfoEditRangeUploadColumn]: EDIT_RANGE.updateId,
    [EXPLORER_LABELS.infoRowDetailUploadStoredRow]:
      formatMiniAppDateTimeSeconds(EDIT_RANGE.serverCreatedAt),
    [EXPLORER_LABELS.infoRowDetailUploadSignedRow]:
      formatMiniAppDateTimeSeconds(EDIT_RANGE.signedAt),
    [EXPLORER_LABELS.documentInfoEditRangeAuthorityColumn]:
      EXPLORER_LABELS.documentInfoEditRangeAuthorityDirect,
  });
});

test("a link to an edit range opens it directly", async () => {
  const view = renderEditRanges(
    { documentInfo: createDocumentInfo({ spans: [EDIT_RANGE] }) },
    EDIT_RANGE_KEY,
  );
  await waitFor(() => expect(editRangeDetail(view)).toBeTruthy());
});

test("a linked edit range says so where no ranges are kept", () => {
  const view = renderEditRanges(
    { documentInfo: createDocumentInfo({ spans: [] }) },
    EDIT_RANGE_KEY,
  );
  expect(view.getByText(EXPLORER_LABELS.infoRowDetailNotLoaded)).toBeTruthy();
});

test("a link to an edit range the document does not have shows the list", async () => {
  const view = renderEditRanges(
    { documentInfo: createDocumentInfo({ spans: [EDIT_RANGE] }) },
    "gone",
  );
  await waitFor(() =>
    expect(view.container.querySelectorAll("tbody tr")).toHaveLength(1),
  );
  expect(view.queryByText(EXPLORER_LABELS.infoRowDetailNotLoaded)).toBeNull();
});
