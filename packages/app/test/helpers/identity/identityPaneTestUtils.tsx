import { expect } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import { DESTROY_KEY_PACKAGE_CONFIRMATION_PHRASE } from "../../../src/components/shared/DestroyKeyPackageConfirmationDialog";
import type { AppHostConfig } from "../../../src/host/AppHostConfig";
import {
  clickPaneAppMenuItem,
  getPaneStatusText,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
} from "../pane/paneTestUtils";

const userIdStatusPattern =
  /(?:userId|User ID):\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/u;

export async function openIdentityManagerFromPane(
  view: ReturnType<typeof renderPane>,
): Promise<HTMLElement> {
  const existingWindowCount =
    view.container.querySelectorAll<HTMLElement>(".window").length;
  fireEvent.click(view.getByRole("button", { name: "Menu" }));
  clickPaneAppMenuItem(view, "Identity Manager");

  await waitFor(() => {
    const windows = view.container.querySelectorAll<HTMLElement>(".window");
    expect(windows.length).toBeGreaterThan(existingWindowCount);
    expect(
      view.container.querySelector(".identity-manager")?.closest(".window"),
    ).toBeInstanceOf(HTMLElement);
  });

  const identityManagerWindow = view.container
    .querySelector(".identity-manager")
    ?.closest(".window");
  invariant(
    identityManagerWindow instanceof HTMLElement,
    "identity manager window not found",
  );
  return identityManagerWindow;
}

export function openIdentityManagerSection(
  identityManagerWindow: HTMLElement,
  section: "Active Sessions" | "General" | "PIN Lock" | "Recovery Key",
): void {
  fireEvent.click(
    within(identityManagerWindow).getByRole("button", { name: section }),
  );
}

export async function destroyKeyPairFromIdentityManager(
  view: ReturnType<typeof renderPane>,
): Promise<void> {
  const identityManagerWindow = await openIdentityManagerFromPane(view);
  fireEvent.click(
    within(identityManagerWindow).getByRole("button", {
      name: "Destroy Key Pair",
    }),
  );
  fireEvent.change(view.getByLabelText(/Type Confirm delete to continue/u), {
    target: { value: DESTROY_KEY_PACKAGE_CONFIRMATION_PHRASE },
  });
  fireEvent.click(view.getByRole("button", { name: "Destroy Key Package" }));
}

export async function registerAndWaitForUserId(
  view: ReturnType<typeof renderPane>,
): Promise<string> {
  const identityManagerWindow = await openIdentityManagerFromPane(view);
  const identityManager = within(identityManagerWindow);
  await waitFor(() => {
    expect(
      identityManager.getByRole("button", { name: "Register" }),
    ).toBeTruthy();
  });
  fireEvent.click(identityManager.getByRole("button", { name: "Register" }));

  let userId = "";
  await waitFor(
    () => {
      const statusText = getPaneStatusText(view);
      const match = userIdStatusPattern.exec(statusText);
      expect(match).toBeTruthy();
      userId = match?.[1] ?? "";
    },
    { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
  );

  const closeButton =
    identityManagerWindow.querySelector<HTMLButtonElement>(".window-close");
  invariant(closeButton, "identity manager close button not found");
  fireEvent.click(closeButton);

  return userId;
}

/** Starts a pane again on the same host, until its status shows `expected`. */
export async function renderReloadedPane(
  hostConfig: AppHostConfig,
  expected: string,
  expectMore?: (statusText: string) => void,
): Promise<ReturnType<typeof renderPane>> {
  const view = renderPane({ hostConfig });
  await waitFor(
    () => {
      const statusText = getPaneStatusText(view);
      expect(statusText).toMatch(/sqlite worker:\s*ready/);
      expect(statusText).toContain(expected);
      expectMore?.(statusText);
    },
    { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
  );
  return view;
}
