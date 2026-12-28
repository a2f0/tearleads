import { afterEach, expect, mock, test } from "bun:test";
import type {
  DocumentAttributionRangesInput,
  DocumentAttributionRangesPage,
  DocumentInfo,
} from "@tearleads/client-sdk";
import { act, cleanup, fireEvent, waitFor } from "@testing-library/react";
import { createElement } from "react";
import { renderInfoPage } from "../../../../../test/helpers/explorer/infoPage";
import { readKeyValueRows } from "../../../../../test/helpers/keyValueRows";
import { formatMiniAppDateTimeSeconds } from "../../../../utils/formatMiniAppDate";
import { EXPLORER_LABELS } from "../../labels";
import { ExplorerDocumentInfoAttributionSections } from "./ExplorerDocumentInfoAttributionSections";
import {
  compactAttributionSegment,
  createAttributionRangesPage,
  createDocumentInfo as createBaseDocumentInfo,
  createRemoteInfoWith,
} from "./ExplorerDocumentInfoSections.testFixtures";

afterEach(() => cleanup());

function createDocumentInfo(input?: {
  attributionRevision?: number | undefined;
  currentManifestHash?: string | undefined;
  includeAttribution?: boolean | undefined;
  localOnly?: boolean | undefined;
}): DocumentInfo {
  if (input?.localOnly) {
    return createBaseDocumentInfo({ remoteInfo: null });
  }
  return createBaseDocumentInfo({
    remoteInfo: createRemoteInfoWith({
      attributionRevision: input?.attributionRevision ?? 7,
      attributionSegments:
        input?.includeAttribution === false ? [] : [compactAttributionSegment],
      currentManifestHash:
        input?.currentManifestHash ?? "document-manifest-hash",
    }),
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

async function expectClosedAndClearedOnRerender(
  updateId: string,
  nextInfo: DocumentInfo,
) {
  let requestCount = 0;
  const loadDocumentAttributionRanges =
    async (): Promise<DocumentAttributionRangesPage> => {
      requestCount += 1;
      return createAttributionRangesPage([
        { ...compactAttributionSegment, updateId },
      ]);
    };
  const view = renderEditRanges({
    documentInfo: createDocumentInfo(),
    loadDocumentAttributionRanges,
  });

  expandEditRanges(view);
  expect(await view.findByText(updateId)).toBeTruthy();

  view.rerender(
    attributionTab({
      documentInfo: nextInfo,
      loadDocumentAttributionRanges,
    }),
  );

  await waitFor(() =>
    expect(view.getByRole("button", { name: "Show edit ranges" })).toBeTruthy(),
  );
  expect(view.container.querySelector("table")).toBeNull();
  expect(requestCount).toBe(1);
}

test("loads only after expansion and lists detailed uploads", async () => {
  const requests: unknown[] = [];
  const loadDocumentAttributionRanges = async (
    input: unknown,
  ): Promise<DocumentAttributionRangesPage> => {
    requests.push(input);
    return createAttributionRangesPage([
      {
        ...compactAttributionSegment,
        endCounter: 5,
        updateId: "update-aaaa",
      },
      {
        ...compactAttributionSegment,
        endCounter: 3,
        peerId: "peer-2",
        updateId: "update-bbbb",
        writerKeyFingerprint: "fingerprint-2",
        writerUserId: "writer-2",
      },
    ]);
  };
  const view = renderEditRanges({
    attributionUserLabelResolver: (userId) =>
      userId === "writer-1" ? "Countess" : null,
    documentInfo: createDocumentInfo(),
    loadDocumentAttributionRanges,
  });

  expect(requests).toHaveLength(0);
  expect(view.container.querySelector("table")).toBeNull();
  expandEditRanges(view);

  await waitFor(() => expect(requests).toHaveLength(1));
  expect(requests).toEqual([
    {
      cursor: null,
      documentId: "document-1",
      expectedRevision: 7,
      limit: 100,
    },
  ]);
  await waitFor(() =>
    expect(view.container.querySelectorAll("tbody tr")).toHaveLength(2),
  );
  expect(view.getByText("0–5")).toBeTruthy();
  expect(view.getByText("5")).toBeTruthy();
  expect(view.getAllByText("Direct")).toHaveLength(2);
  expect(view.getByText("Countess")).toBeTruthy();
  expect(view.getByText("update-aaaa").getAttribute("title")).toBe(
    "update-aaaa",
  );
  expect(view.getByText("update-bbbb")).toBeTruthy();
});
test("appends a revision-bound next page", async () => {
  const cursors: Array<string | null | undefined> = [];
  const view = renderEditRanges({
    documentInfo: createDocumentInfo(),
    loadDocumentAttributionRanges: async (input) => {
      cursors.push(input.cursor);
      const isSecondPage = input.cursor === "next-page";
      return createAttributionRangesPage(
        [
          {
            ...compactAttributionSegment,
            endCounter: isSecondPage ? 4 : 2,
            startCounter: isSecondPage ? 2 : 0,
            updateId: isSecondPage ? "update-second" : "update-first",
          },
        ],
        {
          hasMore: !isSecondPage,
          nextCursor: isSecondPage ? null : "next-page",
        },
      );
    },
  });

  expandEditRanges(view);
  await view.findByText("update-first");
  expect(cursors).toEqual([null]);

  fireEvent.click(view.getByRole("button", { name: "Load more" }));
  await view.findByText("update-second");
  expect(cursors).toEqual([null, "next-page"]);
  expect(view.container.querySelectorAll("tbody tr")).toHaveLength(2);
  expect(view.queryByRole("button", { name: "Load more" })).toBeNull();
});
test("shows an error and retries the failed page", async () => {
  let attempt = 0;
  const view = renderEditRanges({
    documentInfo: createDocumentInfo(),
    loadDocumentAttributionRanges: async () => {
      attempt += 1;
      if (attempt === 1) {
        throw new Error("Range service unavailable");
      }
      return createAttributionRangesPage([
        { ...compactAttributionSegment, updateId: "update-retried" },
      ]);
    },
  });

  expandEditRanges(view);
  expect(await view.findByText("Range service unavailable")).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Retry" }));

  expect(await view.findByText("update-retried")).toBeTruthy();
  expect(attempt).toBe(2);
});
test("closes and clears when the compact revision changes", async () => {
  await expectClosedAndClearedOnRerender(
    "update-1",
    createDocumentInfo({ attributionRevision: 8 }),
  );
});
test("closes and clears when the attribution manifest scope changes", async () => {
  await expectClosedAndClearedOnRerender(
    "old-scope-update",
    createDocumentInfo({
      currentManifestHash: "replacement-document-manifest-hash",
    }),
  );
});
test("ignores a stale page that resolves after the revision changes", async () => {
  let resolvePage: ((page: DocumentAttributionRangesPage) => void) | null =
    null;
  const pendingPage = new Promise<DocumentAttributionRangesPage>((resolve) => {
    resolvePage = resolve;
  });
  const view = renderEditRanges({
    documentInfo: createDocumentInfo(),
    loadDocumentAttributionRanges: async () => pendingPage,
  });

  expandEditRanges(view);
  expect(await view.findByText("Loading edit ranges...")).toBeTruthy();
  view.rerender(
    attributionTab({
      documentInfo: createDocumentInfo({ attributionRevision: 8 }),
      loadDocumentAttributionRanges: async () => pendingPage,
    }),
  );

  await act(async () => {
    resolvePage?.(
      createAttributionRangesPage([
        { ...compactAttributionSegment, updateId: "stale-update" },
      ]),
    );
    await pendingPage;
  });

  expect(view.getByRole("button", { name: "Show edit ranges" })).toBeTruthy();
  expect(view.queryByText("stale-update")).toBeNull();
  expect(view.container.querySelector("table")).toBeNull();
});
test("surfaces a page revision mismatch without mixing its rows", async () => {
  const requests: DocumentAttributionRangesInput[] = [];
  const view = renderEditRanges({
    documentInfo: createDocumentInfo(),
    loadDocumentAttributionRanges: async (input) => {
      requests.push(input);
      const isSecondPage = input.cursor === "next-page";
      const isRestart = requests.length === 3;
      return createAttributionRangesPage(
        [
          {
            ...compactAttributionSegment,
            endCounter: isSecondPage || isRestart ? 2 : 1,
            startCounter: isSecondPage ? 1 : 0,
            updateId: isRestart
              ? "restarted-update"
              : isSecondPage
                ? "mismatched-update"
                : "first-update",
          },
        ],
        {
          attributionRevision: isSecondPage || isRestart ? 8 : 7,
          hasMore: !isSecondPage && !isRestart,
          nextCursor: isSecondPage || isRestart ? null : "next-page",
        },
      );
    },
  });

  expandEditRanges(view);
  await view.findByText("first-update");
  fireEvent.click(view.getByRole("button", { name: "Load more" }));

  expect(
    await view.findByText("Edit attribution changed while loading. Try again."),
  ).toBeTruthy();
  expect(view.getByText("first-update")).toBeTruthy();
  expect(view.queryByText("mismatched-update")).toBeNull();
  expect(view.container.querySelectorAll("tbody tr")).toHaveLength(1);

  fireEvent.click(view.getByRole("button", { name: "Retry" }));
  expect(await view.findByText("restarted-update")).toBeTruthy();
  expect(view.queryByText("first-update")).toBeNull();
  expect(requests.at(-1)).toEqual({
    cursor: null,
    documentId: "document-1",
    limit: 100,
  });
});
test("rejects an initial page from a newer compact attribution revision", async () => {
  const view = renderEditRanges({
    documentInfo: createDocumentInfo({ attributionRevision: 7 }),
    loadDocumentAttributionRanges: async () =>
      createAttributionRangesPage(
        [{ ...compactAttributionSegment, updateId: "newer-update" }],
        { attributionRevision: 8 },
      ),
  });

  expandEditRanges(view);

  expect(
    await view.findByText("Edit attribution changed while loading. Try again."),
  ).toBeTruthy();
  expect(view.queryByText("newer-update")).toBeNull();
  expect(view.container.querySelector("table")).toBeNull();
});
test("is hidden without compact attribution", () => {
  const view = renderEditRanges({
    documentInfo: createDocumentInfo({ includeAttribution: false }),
    loadDocumentAttributionRanges: async () =>
      Promise.reject(new Error("Unexpected edit-ranges request.")),
  });

  expect(view.queryByRole("button", { name: "Show edit ranges" })).toBeNull();
});
test("truncated attribution hydrates paginated range writers", async () => {
  const documentInfo = createDocumentInfo();
  if (!documentInfo.remoteInfo) {
    throw new Error("Expected remote document info");
  }
  documentInfo.remoteInfo.attributionStatus = "truncated";
  documentInfo.remoteInfo.attributionSegments = [];
  const requestHydration = mock(() => undefined);
  const props = {
    documentInfo,
    loadDocumentAttributionRanges: async () =>
      createAttributionRangesPage([
        { ...compactAttributionSegment, updateId: "page-update" },
      ]),
  };
  const view = renderEditRanges({
    ...props,
    requestAttributionProfileHydration: requestHydration,
  });

  expandEditRanges(view);
  await waitFor(() =>
    expect(requestHydration).toHaveBeenCalledWith({
      contributorUserIds: ["writer-1"],
      documentId: "document-1",
    }),
  );
  const replayHydration = mock(() => undefined);
  view.rerender(
    attributionTab({
      ...props,
      requestAttributionProfileHydration: replayHydration,
    }),
  );
  await waitFor(() => expect(replayHydration).toHaveBeenCalledTimes(1));
});
test("is hidden for local-only documents", () => {
  const view = renderEditRanges({
    documentInfo: createDocumentInfo({ localOnly: true }),
    loadDocumentAttributionRanges: async () =>
      Promise.reject(new Error("Unexpected edit-ranges request.")),
  });

  expect(view.queryByRole("button", { name: "Show edit ranges" })).toBeNull();
});

// Ids long enough that the table has to shorten them.
const EDIT_RANGE = {
  ...compactAttributionSegment,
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

test("an edit range opens in place of the tab, its ids whole", async () => {
  const view = renderEditRanges({
    attributionUserLabelResolver: () => "Countess",
    documentInfo: createDocumentInfo(),
    loadDocumentAttributionRanges: async () =>
      createAttributionRangesPage([EDIT_RANGE]),
  });
  expandEditRanges(view);
  await waitFor(() =>
    expect(view.container.querySelectorAll("tbody tr")).toHaveLength(1),
  );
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
    // The server's receipt and the writer's signed time are separate facts.
    [EXPLORER_LABELS.infoRowDetailUploadStoredRow]:
      formatMiniAppDateTimeSeconds(EDIT_RANGE.createdAt),
    [EXPLORER_LABELS.infoRowDetailUploadSignedRow]:
      formatMiniAppDateTimeSeconds(EDIT_RANGE.signedAt),
    [EXPLORER_LABELS.documentInfoEditRangeAuthorityColumn]:
      EXPLORER_LABELS.documentInfoEditRangeAuthorityDirect,
  });
});

function renderLinkedRange(
  loadDocumentAttributionRanges: EditRangesProps["loadDocumentAttributionRanges"],
  { documentInfo = createDocumentInfo(), rowKey = EDIT_RANGE_KEY } = {},
) {
  return renderEditRanges(
    { documentInfo, loadDocumentAttributionRanges },
    rowKey,
  );
}

const loadEditRange = async () => createAttributionRangesPage([EDIT_RANGE]);

test("a link to an edit range loads the list and opens it", async () => {
  const view = renderLinkedRange(loadEditRange);
  expect(view.queryByRole("button", { name: "Show edit ranges" })).toBeNull();
  await waitFor(() => expect(editRangeDetail(view)).toBeTruthy());
});

test("a linked edit range on a later page opens once that page loads", async () => {
  const view = renderLinkedRange(async ({ cursor }) =>
    cursor === "next-page"
      ? loadEditRange()
      : createAttributionRangesPage(
          [{ ...compactAttributionSegment, updateId: "update-first" }],
          { hasMore: true, nextCursor: "next-page" },
        ),
  );
  expect(
    await view.findByText(EXPLORER_LABELS.infoRowDetailNotLoaded),
  ).toBeTruthy();
  fireEvent.click(view.getByRole("button", { name: "Load more" }));
  await waitFor(() => expect(editRangeDetail(view)).toBeTruthy());
});

test("a linked edit range says so where no ranges are kept", () => {
  const view = renderLinkedRange(loadEditRange, {
    documentInfo: createDocumentInfo({ localOnly: true }),
  });
  expect(view.getByText(EXPLORER_LABELS.infoRowDetailNotLoaded)).toBeTruthy();
});

test("a linked edit range whose list fails to load shows only the failure", async () => {
  const view = renderLinkedRange(() => Promise.reject(new Error("no luck")));
  expect(await view.findByText("no luck")).toBeTruthy();
  expect(view.queryByText(EXPLORER_LABELS.infoRowDetailNotLoaded)).toBeNull();
});

test("a link to an edit range the document does not have shows the list", async () => {
  const view = renderLinkedRange(loadEditRange, { rowKey: "gone" });
  await waitFor(() =>
    expect(view.container.querySelectorAll("tbody tr")).toHaveLength(1),
  );
  expect(view.queryByText(EXPLORER_LABELS.infoRowDetailNotLoaded)).toBeNull();
});
