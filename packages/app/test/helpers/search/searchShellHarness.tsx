import { expect } from "bun:test";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type { EngineClient } from "@tearleads/client-sdk";
import { RoutedPane, WindowStateProvider } from "@tearleads/windowing";
import {
  fireEvent,
  type RenderResult,
  render,
  waitFor,
} from "@testing-library/react";
import type { ComponentType } from "react";
import { SEARCH_LABELS } from "../../../src/mini-apps/search/labels";
import { Search } from "../../../src/mini-apps/search/Search";
import { MiniAppBusProvider } from "../../../src/mini-apps/shared/bus/bus";
import { AppNavigationTestProvider } from "../appNavigationTestProvider";
import { createMiniApps, EmptyMiniApp } from "../miniAppBusFixtures";
import { createRealSearchSdkFixture } from "../realSearchSdkFixture";
import {
  clickHistoryButton,
  createSearchShellFixture,
  installBrowserHistoryHarness,
  renderRoutedSearchShell,
} from "../searchHistoryRestoreTestUtils";
import type { SpyCleanup } from "./searchTestHarness";

export interface RoutedSearchShellContext {
  readonly engineClient: EngineClient;
  readonly rotateDomainScope: () => void;
  readonly view: RenderResult;
}

export async function withRoutedSearchShell(
  dbName: string,
  spies: SpyCleanup,
  run: (ctx: RoutedSearchShellContext) => Promise<void>,
  options?: {
    readonly explorerComponent?: ComponentType;
    readonly homeAppId?: "explorer" | "search";
  },
): Promise<void> {
  const history = installBrowserHistoryHarness("/app/search");
  const { database, engineClient, rotateDomainScope, sdk } =
    await createSearchShellFixture(dbName, spies.spies);
  let view: RenderResult | null = null;
  try {
    if (options?.explorerComponent) {
      const ExplorerComponent = options.explorerComponent;
      const apps = {
        ...createMiniApps(EmptyMiniApp),
        explorer: {
          createComponent: () => ExplorerComponent,
          title: "Explorer",
        },
        search: { createComponent: () => Search, title: "Search" },
      };
      view = render(
        <WindowStateProvider>
          <AppNavigationTestProvider
            launcher={{ apps, homeAppId: options.homeAppId ?? "search" }}
            mode="routed"
          >
            <MiniAppBusProvider>
              <RoutedPane menuIcon={<span>M</span>} />
            </MiniAppBusProvider>
          </AppNavigationTestProvider>
        </WindowStateProvider>,
      );
    } else {
      view = renderRoutedSearchShell();
    }
    await run({ engineClient, rotateDomainScope, view });
  } finally {
    view?.unmount();
    sdk.dispose();
    database.close();
    history.restore();
  }
}

export interface RealSearchSdkContext {
  readonly engineClient: EngineClient;
  readonly loggedErrors: Array<{ error: unknown; message: string }>;
  readonly setView: (mounted: RenderResult) => void;
}

export async function withRealSearchSdk(
  dbName: string,
  spies: SpyCleanup,
  run: (ctx: RealSearchSdkContext) => Promise<void>,
  options?: {
    readonly includeRoadmapDoc?: boolean;
    readonly userSystemContainers?: ReadonlyArray<UserSystemContainer>;
  },
): Promise<void> {
  const fixture = await createRealSearchSdkFixture(dbName, options);
  spies.push(...fixture.spies);
  const state: { view: RenderResult | null } = { view: null };
  try {
    await run({
      engineClient: fixture.engineClient,
      loggedErrors: fixture.loggedErrors,
      setView: (mounted) => {
        state.view = mounted;
      },
    });
  } finally {
    state.view?.unmount();
    fixture.sdk.dispose();
    fixture.database.close();
  }
}

export function readSearchBoxValue(view: RenderResult): string {
  return (view.getByRole("searchbox") as HTMLInputElement).value;
}

export function queryDocumentRow(
  view: Pick<RenderResult, "container">,
  docId: string,
): HTMLElement | null {
  return view.container.querySelector<HTMLElement>(
    `[data-document-local-id="${docId}"]`,
  );
}

export function queryContainerRow(
  view: Pick<RenderResult, "container">,
  containerId: string,
): HTMLElement | null {
  return view.container.querySelector<HTMLElement>(
    `[data-container-id="${containerId}"]`,
  );
}

export async function waitForDocumentRow(
  view: RenderResult,
  docId: string,
): Promise<HTMLElement> {
  return waitFor(() => {
    const row = queryDocumentRow(view, docId);
    expect(row).not.toBeNull();
    if (!row) {
      throw new Error(`Expected document row ${docId}.`);
    }
    return row;
  });
}

export async function searchAndWaitForDocument(
  view: RenderResult,
  query: string,
  docId: string,
): Promise<HTMLElement> {
  fireEvent.change(view.getByRole("searchbox"), { target: { value: query } });
  return waitForDocumentRow(view, docId);
}

export async function openDocumentAndWaitForExplorerRoute(
  view: RenderResult,
  docId: string,
  expectedRoute: string,
): Promise<void> {
  const row = queryDocumentRow(view, docId);
  if (!row) {
    throw new Error(`Expected document row ${docId} to click.`);
  }
  fireEvent.click(row);
  await waitFor(() => {
    expect(view.getByTestId("explorer-route").textContent).toBe(expectedRoute);
  });
}

export async function clickHistoryAndWaitForExplorerRoute(
  view: RenderResult,
  direction: "Back" | "Forward",
  expectedRoute: string,
): Promise<void> {
  clickHistoryButton(view, direction);
  await waitFor(() => {
    expect(view.getByTestId("explorer-route").textContent).toBe(expectedRoute);
  });
}

export async function clickHistoryAndWaitForQuery(
  view: RenderResult,
  direction: "Back" | "Forward",
  expectedQuery: string,
): Promise<void> {
  clickHistoryButton(view, direction);
  await waitFor(() => {
    expect(readSearchBoxValue(view)).toBe(expectedQuery);
  });
}

export function setResultScrollTop(
  view: RenderResult,
  scrollTop: number,
): void {
  const frame = view.container.querySelector<HTMLDivElement>(
    ".search-item-table-wrap",
  );
  expect(frame).not.toBeNull();
  if (frame) {
    frame.scrollTop = scrollTop;
    fireEvent.scroll(frame);
  }
}

export function readResultScrollTop(view: RenderResult): number | undefined {
  return view.container.querySelector<HTMLDivElement>(".search-item-table-wrap")
    ?.scrollTop;
}

export async function waitForEnabledCurrentFolderButton(
  view: RenderResult,
): Promise<HTMLButtonElement> {
  return waitFor(() => {
    const button = view.getByRole("button", {
      name: /Current folder/,
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    return button;
  });
}

export function selectPortalTypeFilterOption(
  view: RenderResult,
  optionLabel: string,
): void {
  fireEvent.click(
    view.getByRole("combobox", { name: SEARCH_LABELS.documentTypeFilterLabel }),
  );
  const option = Array.from(
    document.body.querySelectorAll<HTMLButtonElement>(
      '.mini-app-select-menu-popover--portal [role="option"], .mini-app-select-menu-popover--portal button',
    ),
  ).find((button) => button.textContent?.trim() === optionLabel);
  if (!option) {
    throw new Error(`Expected ${optionLabel} option in type menu.`);
  }
  fireEvent.click(option);
}
