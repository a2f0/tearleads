import { expect, spyOn } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
import { WindowMenuProvider, WindowToolBar } from "@tearleads/windowing";
import {
  act,
  fireEvent,
  type RenderResult,
  render,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { Root } from "../../../src/mini-apps/root/Root";
import {
  createIdentityManagerHostConfig,
  IdentityManagerTestRuntime,
  TestWebSocket,
} from "../identity/identityManagerTestRuntime";

/**
 * Renders the root console for a logged-in session, root or not, under the
 * window toolbar that carries its Back, Refresh, and Audit activity.
 *
 * Omits the Rust engine host so tests that spy directly on `tearleads.root` do
 * not race an asynchronous engine boot switching `useRootAdminClient()` over
 * to `createEngineRootAdmin` mid-test; the Rust engine adapter is covered in
 * `engineBillingAndRoot.integration.test.tsx`.
 */
export async function renderRootWithSession(isRoot: boolean): Promise<{
  readonly restore: () => void;
  readonly tearleads: Tearleads;
  readonly view: RenderResult;
}> {
  const originalWebSocket = globalThis.WebSocket;
  Reflect.set(globalThis, "WebSocket", TestWebSocket);
  const hostConfig = createIdentityManagerHostConfig().withOverrides({
    createEngineClient: undefined,
    deleteEngineDatabase: undefined,
  });
  const tearleadsRef: { current: Tearleads | null } = { current: null };
  const runtimeElement = (children?: ReactNode) => (
    <IdentityManagerTestRuntime
      hostConfig={hostConfig}
      onTearleadsReady={(sdk) => {
        tearleadsRef.current = sdk;
      }}
    >
      {children}
    </IdentityManagerTestRuntime>
  );
  const view = render(runtimeElement());
  await waitFor(() => {
    expect(tearleadsRef.current).toBeTruthy();
  });
  const tearleads = tearleadsRef.current;
  if (!tearleads) {
    throw new Error("Expected Tearleads SDK to be available after render.");
  }
  spyOn(tearleads, "requestWebSocketTicket").mockResolvedValue(null);
  await act(async () => {
    // Root standing is bound to the signing identity that logged in, so the
    // session needs a loaded key pair just as a real login would.
    await tearleads.identity.setKeyPairs({
      encapsulationKeyPair: null,
      signingFingerprint: "c".repeat(64),
      signingKeyPair: generateSigningSeedAndKeyPair(),
    });
    tearleads.session.setContext({
      authToken: "test-token",
      containerId: "container-1",
      isAuthenticated: true,
      isRoot,
      organizationId: "org-1",
      userId: "user-1",
    });
  });
  view.rerender(
    runtimeElement(
      <WindowMenuProvider>
        <WindowToolBar />
        <Root />
      </WindowMenuProvider>,
    ),
  );
  return {
    tearleads,
    restore: () => Reflect.set(globalThis, "WebSocket", originalWebSocket),
    view,
  };
}

/** The window toolbar the console registers its Back, Refresh, and actions in. */
export function rootToolbar(view: RenderResult) {
  return within(view.getByRole("toolbar", { name: "Toolbar" }));
}

/**
 * Clicks a window toolbar button: Back, Refresh, or Audit activity. It waits
 * for the button, since a view's registration reaches the toolbar a render
 * after the view itself: a report's error can show while Refresh still reads
 * "Refreshing...".
 */
export async function clickRootToolbarButton(view: RenderResult, name: string) {
  fireEvent.click(await rootToolbar(view).findByRole("button", { name }));
}

/** Opens Reports, then the report the listing labels `label`. */
export async function openRootReport(
  view: RenderResult,
  label: string,
): Promise<void> {
  fireEvent.click(view.getByRole("button", { name: "Reports" }));
  const listing = await view.findByRole("table", { name: "Reports" });
  fireEvent.click(within(listing).getByRole("button", { name: label }));
}
