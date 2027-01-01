import { expect } from "bun:test";
import {
  fireEvent,
  type RenderResult,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import type { AppHostConfig } from "../../../src/host/AppHostConfig";
import {
  saveSystemMonitorMode,
  systemMonitorModeStorageKey,
} from "../../../src/mini-apps/system-monitor/systemMonitorMode";
import { DeveloperModeProvider } from "../../../src/providers/developer-mode/DeveloperModeProvider";
import {
  DualPaneProvider,
  PaneSideProvider,
} from "../../../src/shell/pane/dual-pane";
import { PaneProvider } from "../../../src/shell/pane/runtime/PaneProvider";
import { Pane } from "../../../src/shell/pane/shell/Pane";
import { registerAndWaitForUserId } from "../identity/identityPaneTestUtils";
import { renderEmptyDesktop } from "../renderEmptyDesktop";
import {
  createTestHostConfig,
  generateIdentityAndWaitForDb,
  getExplorerContainerItem,
  openExplorer,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  type renderPane,
} from "./paneTestUtils";
import { PaneWindowingTestProvider } from "./paneWindowingTestProvider";

export function renderPinnedDesktopPane(
  options: {
    readonly autoProvisionEnabled?: boolean;
    readonly children?: ReactNode;
    readonly hostConfig?: AppHostConfig;
  } = {},
): RenderResult {
  saveSystemMonitorMode(systemMonitorModeStorageKey("left"), "pinned");
  return renderEmptyDesktop(
    <PaneWindowingTestProvider>
      <DeveloperModeProvider>
        <DualPaneProvider>
          <PaneSideProvider side="left">
            <PaneProvider
              autoProvisionEnabled={options.autoProvisionEnabled ?? true}
              hostConfig={options.hostConfig ?? createTestHostConfig()}
            >
              {options.children}
              <Pane className="pane" />
            </PaneProvider>
          </PaneSideProvider>
        </DualPaneProvider>
      </DeveloperModeProvider>
    </PaneWindowingTestProvider>,
  );
}

export async function renderRegisteredPinnedDesktopPane(
  hostConfig?: AppHostConfig,
): Promise<RenderResult> {
  const view = renderPinnedDesktopPane(hostConfig ? { hostConfig } : {});
  await generateIdentityAndWaitForDb(view);
  await registerAndWaitForUserId(view);
  return view;
}

/** Waits until the window lists one contact of this name, and no second. */
export async function waitForSoleContact(
  contactsWindow: HTMLElement,
  name: string,
): Promise<void> {
  await waitFor(
    () => {
      expect(
        within(contactsWindow).getAllByRole("button", { name }),
      ).toHaveLength(1);
    },
    { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
  );
}

export async function createContactByFirstName(
  contactsWindow: HTMLElement,
  firstName: string,
): Promise<void> {
  const contacts = within(contactsWindow);
  fireEvent.click(await contacts.findByRole("menuitem", { name: "File" }));
  fireEvent.click(
    await contacts.findByRole("menuitem", { name: "New Contact" }),
  );
  fireEvent.change(await contacts.findByLabelText("First name"), {
    target: { value: firstName },
  });
  fireEvent.click(contacts.getByRole("button", { name: "Create" }));
  await contacts.findByRole("heading", { name: firstName });
}

export async function addContactAddress(
  window: HTMLElement,
  input: {
    readonly label: string;
    readonly postalCode?: string;
    readonly street: string;
  },
): Promise<void> {
  const scope = within(window);
  fireEvent.click(await scope.findByRole("button", { name: "Add address" }));
  const form = within(
    await scope.findByRole("form", { name: "Address editor" }),
  );
  fireEvent.change(form.getByLabelText("Label"), {
    target: { value: input.label },
  });
  fireEvent.change(form.getByLabelText("Street address"), {
    target: { value: input.street },
  });
  if (input.postalCode !== undefined) {
    fireEvent.change(form.getByLabelText("Postal code"), {
      target: { value: input.postalCode },
    });
  }
  fireEvent.click(form.getByRole("button", { name: "Save address" }));
  await waitFor(() => {
    expect(scope.queryByRole("form", { name: "Address editor" })).toBeNull();
    expect(scope.getByText(input.street)).toBeTruthy();
  });
}

export async function openExplorerContactsTable(
  view: ReturnType<typeof renderPane>,
  timeout = PANE_ASYNC_TEST_TIMEOUT_MS,
) {
  const explorerWindow = await openExplorer(view);
  const explorer = within(explorerWindow);
  await waitFor(
    () => {
      expect(getExplorerContainerItem(explorerWindow, "Contacts")).toBeTruthy();
    },
    { timeout },
  );
  fireEvent.click(getExplorerContainerItem(explorerWindow, "Contacts"));
  await explorer.findByRole(
    "table",
    { name: "Items in Contacts" },
    { timeout },
  );
  const getTable = () =>
    within(explorer.getByRole("table", { name: "Items in Contacts" }));
  return { explorer, explorerWindow, getTable };
}
