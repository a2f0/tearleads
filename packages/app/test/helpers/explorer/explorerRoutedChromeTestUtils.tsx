import { expect } from "bun:test";
import type { DocumentSummary } from "@tearleads/client-sdk";
import {
  useWindowBackActionValue,
  useWindowTitleBarActions,
  WindowMenuProvider,
} from "@tearleads/windowing";
import { type RenderResult, render } from "@testing-library/react";
import type { ReactNode } from "react";
import { useExplorerItemViewState } from "../../../src/mini-apps/explorer/detail/item-views/explorerItemViewContext";
import { useExplorerRoutedChromeActions } from "../../../src/mini-apps/explorer/ExplorerRoutedChrome";
import type { useExplorerModel } from "../../../src/mini-apps/explorer/hooks/useExplorerModel";
import { FIRST_EXPLORER_INFO_PLACE } from "../../../src/mini-apps/explorer/model/explorerInfoPlace";

type ExplorerModel = ReturnType<typeof useExplorerModel>;

/** Replaces what it names, and only that within the two nested states. */
type ExplorerModelOverrides = Omit<
  Partial<ExplorerModel>,
  "routeState" | "selection"
> & {
  routeState?: Partial<ExplorerModel["routeState"]>;
  selection?: Partial<ExplorerModel["selection"]>;
};

/** Explorer showing the Contacts folder, with every action allowed. */
function createExplorerModel({
  routeState,
  selection,
  ...overrides
}: ExplorerModelOverrides): ExplorerModel {
  return {
    activeContainerHasRules: false,
    canCreateChildInActiveContainer: true,
    canCreateContactInActiveContainer: true,
    canCreateStructuredDocumentInActiveContainer: true,
    canUploadToActiveContainer: true,
    canLinkSelectedDocument: true,
    canMoveSelectedDocument: true,
    explorer: { ready: true },
    isActiveContactsContainer: true,
    modalState: {
      openCreateChildModal: () => undefined,
      openLinkDocumentModal: () => undefined,
      openMoveDocumentModal: () => undefined,
    },
    openInlineDocument: () => undefined,
    routeState: {
      infoNavigation: {
        closeInfoRow: () => undefined,
        place: FIRST_EXPLORER_INFO_PLACE,
      },
      navigateBackFromBlobBrowser: () => undefined,
      openBlobBrowserRoute: () => undefined,
      openContainerInfoRoute: () => undefined,
      openDocumentInfoRoute: () => undefined,
      openSyncLanesRoute: () => undefined,
      openOutgoingRoute: () => undefined,
      route: { view: "selection" },
      selectExplorerDocument: () => undefined,
      selectExplorerItem: () => undefined,
      showSelectionRoute: () => undefined,
      ...routeState,
    },
    selectDocumentProjection: () => undefined,
    selection: {
      activeContainerId: "contacts-container",
      selectedDocument: undefined,
      ...selection,
    },
    ...overrides,
  } as unknown as ExplorerModel;
}

/** The selection while a document, a note by default, is open in a folder. */
export function selectDocumentIn(
  containerId: string,
  overrides: Partial<DocumentSummary> = {},
): Partial<ExplorerModel["selection"]> {
  return {
    activeContainerId: containerId,
    selectedDocument: {
      containerId,
      documentId: "document-1",
      id: "note-1",
      title: "Note",
      updatedAt: "2026-07-07T00:00:00.000Z",
      ...overrides,
    },
  };
}

function ToolbarProbe() {
  const actions = useWindowTitleBarActions();

  return (
    <div aria-label="Toolbar" role="toolbar">
      {actions.map((action) => (
        <button
          aria-label={action.label}
          disabled={action.disabled}
          key={action.id}
          type="button"
          onClick={action.onClick}
        />
      ))}
    </div>
  );
}

function BackProbe() {
  const backAction = useWindowBackActionValue();

  if (!backAction) {
    return null;
  }

  return (
    <button
      aria-label={backAction.label}
      disabled={backAction.disabled}
      type="button"
      onClick={backAction.onClick}
    />
  );
}

const noop = () => undefined;

function ExplorerRoutedChromeHarness({
  historyCanGoBack,
  model,
}: {
  historyCanGoBack: boolean;
  model: ExplorerModel;
}) {
  // The real view state, so a test can cycle the switch and read its label.
  const itemView = useExplorerItemViewState();
  const selectionToolbar = useExplorerRoutedChromeActions({
    historyCanGoBack,
    itemView,
    model,
    openStructuredDocumentGrid: noop,
    triggerUpload: noop,
  });

  return (
    <>
      {selectionToolbar}
      <ToolbarProbe />
      <BackProbe />
    </>
  );
}

/**
 * Renders the chrome inside a window menu, as Explorer is, with any `siblings`
 * (such as a document type's own toolbar actions) beside it.
 */
export function renderExplorerRoutedChrome(
  overrides: ExplorerModelOverrides = {},
  {
    historyCanGoBack = false,
    siblings,
  }: { historyCanGoBack?: boolean; siblings?: ReactNode } = {},
): RenderResult {
  return render(
    <WindowMenuProvider>
      <ExplorerRoutedChromeHarness
        historyCanGoBack={historyCanGoBack}
        model={createExplorerModel(overrides)}
      />
      {siblings}
    </WindowMenuProvider>,
  );
}

/** The button a screen reader calls `name`, once it is on screen. */
export async function findButton(
  view: RenderResult,
  name: string,
): Promise<HTMLButtonElement> {
  return (await view.findByRole("button", { name })) as HTMLButtonElement;
}

export function expectNoButtons(
  view: RenderResult,
  ...names: ReadonlyArray<string>
): void {
  for (const name of names) {
    expect(view.queryByRole("button", { name })).toBeNull();
  }
}
