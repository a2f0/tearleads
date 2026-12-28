import { afterEach, expect, test } from "bun:test";
import {
  useWindowBackActionValue,
  WindowMenuProvider,
} from "@tearleads/windowing";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { useExplorerRoutedChromeActions } from "./ExplorerRoutedChrome";
import type { useExplorerModel } from "./hooks/useExplorerModel";
import { EXPLORER_LABELS } from "./labels";
import { FIRST_EXPLORER_INFO_PLACE } from "./model/explorerInfoPlace";
import type { ExplorerRoute } from "./routes";

type ExplorerModel = ReturnType<typeof useExplorerModel>;

afterEach(cleanup);

function createBlobRouteModel(
  route: ExplorerRoute,
  navigateBackFromBlobBrowser: () => void = () => undefined,
): ExplorerModel {
  return {
    canCreateChildInActiveContainer: false,
    canCreateContactInActiveContainer: false,
    canCreateStructuredDocumentInActiveContainer: false,
    canLinkSelectedDocument: false,
    canMoveSelectedDocument: false,
    canUploadToActiveContainer: false,
    explorer: { ready: true },
    isActiveContactsContainer: false,
    modalState: {
      openCreateChildModal: () => undefined,
      openLinkDocumentModal: () => undefined,
      openMoveDocumentModal: () => undefined,
    },
    openInlineDocument: () => undefined,
    routeState: {
      infoNavigation: { place: FIRST_EXPLORER_INFO_PLACE },
      navigateBackFromBlobBrowser,
      openBlobBrowserRoute: () => undefined,
      openContainerInfoRoute: () => undefined,
      openDocumentInfoRoute: () => undefined,
      openSyncLanesRoute: () => undefined,
      openOutgoingRoute: () => undefined,
      route,
      showSelectionRoute: () => undefined,
    },
    selectDocumentProjection: () => undefined,
    selection: {
      activeContainerId: null,
      selectedDocument: undefined,
    },
  } as unknown as ExplorerModel;
}

function BackProbe() {
  const action = useWindowBackActionValue();
  return action ? (
    <button type="button" aria-label={action.label} onClick={action.onClick} />
  ) : null;
}

function BlobBackHarness({
  children,
  historyCanGoBack = false,
  model,
}: {
  children?: ReactNode;
  historyCanGoBack?: boolean;
  model: ExplorerModel;
}) {
  useExplorerRoutedChromeActions({
    historyCanGoBack,
    itemView: { cycleView: () => undefined, nextView: "large-rows" },
    model,
    openStructuredDocumentGrid: () => undefined,
    triggerUpload: () => undefined,
  });
  return (
    <>
      {children}
      <BackProbe />
    </>
  );
}

test("blob browser Back returns to its navigation origin with no history", async () => {
  const navigatedBack: number[] = [];
  const model = createBlobRouteModel(
    {
      blobId: null,
      storageKey: "front-storage-key",
      view: "blob-browser",
    },
    () => navigatedBack.push(1),
  );
  const view = render(
    <WindowMenuProvider>
      <BlobBackHarness model={model} />
    </WindowMenuProvider>,
  );

  fireEvent.click(
    await view.findByRole("button", {
      name: EXPLORER_LABELS.blobBrowserBackAction,
    }),
  );
  expect(navigatedBack).toEqual([1]);
});

test("blob browser leaves Back to host history when there is history", async () => {
  const model = createBlobRouteModel({
    blobId: "front-blob",
    storageKey: null,
    view: "blob-browser",
  });
  const view = render(
    <WindowMenuProvider>
      <BlobBackHarness historyCanGoBack model={model} />
    </WindowMenuProvider>,
  );

  await waitFor(() => {
    expect(
      view.queryByRole("button", {
        name: EXPLORER_LABELS.blobBrowserBackAction,
      }),
    ).toBeNull();
  });
});

test("direct blob link with no history gets a Back fallback", async () => {
  const navigatedBack: number[] = [];
  const model = createBlobRouteModel(
    {
      blobId: "front-blob",
      storageKey: null,
      view: "blob-browser",
    },
    () => navigatedBack.push(1),
  );
  const view = render(
    <WindowMenuProvider>
      <BlobBackHarness model={model} />
    </WindowMenuProvider>,
  );

  fireEvent.click(
    await view.findByRole("button", {
      name: EXPLORER_LABELS.blobBrowserBackAction,
    }),
  );
  expect(navigatedBack).toEqual([1]);
});
