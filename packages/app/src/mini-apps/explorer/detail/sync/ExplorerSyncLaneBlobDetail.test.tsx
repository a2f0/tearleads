import { afterEach, expect, test } from "bun:test";
import type { DocumentSummary, SyncLaneSnapshot } from "@tearleads/client-sdk";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { renderInfoPage } from "../../../../../test/helpers/explorer/infoPage";
import {
  CREATED_AT,
  createSnapshot,
  lane as createSyncLane,
} from "../../../../../test/helpers/explorer/syncPanelFixtures";
import { EXPLORER_LABELS } from "../../labels";
import { ExplorerSyncLanesPanelView } from "./ExplorerSyncLanesPanel";

afterEach(cleanup);

function createLane(blobStorageKey: string | null): SyncLaneSnapshot {
  return createSyncLane({
    blobStorageKey,
    key: blobStorageKey ? "blob-upload:blob-1" : "documents:local-1",
    label: blobStorageKey ? "Upload report.pdf" : "Document local-1",
    lastAction: "completed",
    lastActionAt: CREATED_AT,
    lastCompletedAt: CREATED_AT,
    lastRequestedAt: CREATED_AT,
    lastStartedAt: CREATED_AT,
    phase: blobStorageKey ? "blob" : "document",
    requestCount: 1,
    runCount: 1,
    status: "complete",
  });
}

function renderBlobLane(blobStorageKey: string | null) {
  const openedStorageKeys: string[] = [];
  const target = createLane(blobStorageKey);
  const view = renderInfoPage(
    <ExplorerSyncLanesPanelView
      onOpenBlobDetail={(storageKey) => openedStorageKeys.push(storageKey)}
      onOpenLaneDetail={() => undefined}
      selectedLaneKey={target.key}
      snapshot={createSnapshot([target])}
    />,
  );
  return { openedStorageKeys, view };
}

test("blob lane detail opens the matching Blob Browser storage key", () => {
  const { openedStorageKeys, view } = renderBlobLane(
    "documents/local-1/report.pdf",
  );

  fireEvent.click(
    view.getByRole("button", {
      name: EXPLORER_LABELS.syncLanesOpenBlobAction,
    }),
  );

  expect(openedStorageKeys).toEqual(["documents/local-1/report.pdf"]);
});

test("non-blob lane detail omits the Blob Browser action", () => {
  const { view } = renderBlobLane(null);

  expect(
    view.queryByRole("button", {
      name: EXPLORER_LABELS.syncLanesOpenBlobAction,
    }),
  ).toBeNull();
});

test("blob lane Label and Key open the blob being uploaded", () => {
  const { openedStorageKeys, view } = renderBlobLane(
    "documents/local-1/report.pdf",
  );

  fireEvent.click(
    view.getByRole("button", {
      name: `${EXPLORER_LABELS.syncLanesOpenBlobAction}: Upload report.pdf`,
    }),
  );
  fireEvent.click(
    view.getByRole("button", {
      name: `${EXPLORER_LABELS.syncLanesOpenBlobAction}: blob-upload:blob-1`,
    }),
  );

  expect(openedStorageKeys).toEqual([
    "documents/local-1/report.pdf",
    "documents/local-1/report.pdf",
  ]);
});

function renderDocumentLane(summary: DocumentSummary | null) {
  const opened: Array<{ containerId: string; localId: string }> = [];
  const loaded: string[] = [];
  const target = createLane(null);
  const view = renderInfoPage(
    <ExplorerSyncLanesPanelView
      documentLinks={{
        loadDocumentSummary: async (localId) => {
          loaded.push(localId);
          return summary;
        },
        openDocument: (localId, containerId) =>
          opened.push({ containerId, localId }),
      }}
      onOpenLaneDetail={() => undefined}
      selectedLaneKey={target.key}
      snapshot={createSnapshot([target])}
    />,
  );
  return { loaded, opened, view };
}

test("document lane Label and Key open the document being synced", async () => {
  const { loaded, opened, view } = renderDocumentLane({
    containerId: "folder-1",
    id: "local-1",
  } as DocumentSummary);
  const open = `${EXPLORER_LABELS.syncLanesOpenDocumentAction}: `;

  fireEvent.click(
    await view.findByRole("button", { name: `${open}Document local-1` }),
  );
  fireEvent.click(
    view.getByRole("button", { name: `${open}documents:local-1` }),
  );

  expect(loaded).toEqual(["local-1"]);
  expect(opened).toEqual([
    { containerId: "folder-1", localId: "local-1" },
    { containerId: "folder-1", localId: "local-1" },
  ]);
});

test("a document lane without a shown document keeps plain text", async () => {
  // Unhydrated here, or orphaned: there is no folder to open it in.
  for (const summary of [
    null,
    { containerId: null, id: "local-1" } as DocumentSummary,
  ]) {
    const { loaded, view } = renderDocumentLane(summary);
    await waitFor(() => expect(loaded).toEqual(["local-1"]));
    expect(view.getAllByText("Document local-1").length).toBeGreaterThan(0);
    expect(
      view.queryByRole("button", {
        name: new RegExp(EXPLORER_LABELS.syncLanesOpenDocumentAction),
      }),
    ).toBeNull();
    cleanup();
  }
});
