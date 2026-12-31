import { afterEach, expect, spyOn, test } from "bun:test";
import { fireEvent, waitFor, within } from "@testing-library/react";
import { openIdentityManagerFromPane } from "../../../test/helpers/identity/identityPaneTestUtils";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../test/helpers/msw/server";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  getExplorerContainerItem,
  getPaneStatusText,
  openExplorer,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  renderPane,
  waitForPaneRuntimeToSettle,
} from "../../../test/helpers/pane/paneTestUtils";

import { DEVICE_UNKNOWN_MESSAGE } from "../autoAuthentication";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

// A registration whose HTTP response dropped in flight leaves this install
// with no stored session or database record of the account, which locally
// looks the same as a wiped install. It therefore does not sign in by itself:
// retrying Register sees the server's 409 duplicate-signing-key refusal and
// offers "Add This Device", which recovers the original identity and folders.
test.each([false, true])(
  "a committed registration recovers its original identity and containers via Add This Device (retry: %s)",
  async (retry) => {
    useTestApiAppHandlers();
    const originalFetch = globalThis.fetch;
    let registeredUserId: string | null = null;
    let registrationCount = 0;
    const registrationStatuses: number[] = [];
    let failedChallengeCount = 0;
    const fetchWithLostResponse = Object.assign(
      async (...args: Parameters<typeof fetch>) => {
        const request = new Request(...args);
        const path = new URL(request.url).pathname;
        if (
          retry &&
          registrationCount === 2 &&
          path === "/auth/challenge" &&
          failedChallengeCount === 0
        ) {
          failedChallengeCount += 1;
          return new Response(null, { status: 503 });
        }
        const response = await originalFetch(...args);
        if (path === "/auth/register" && request.method === "POST") {
          registrationCount += 1;
          registrationStatuses.push(response.status);
          if (registrationCount > 1) {
            return response;
          }
          registeredUserId = (await response.json()).userId;
          return new Response(JSON.stringify({ error: "Response lost" }), {
            status: 524,
            headers: { "Content-Type": "application/json" },
          });
        }
        return response;
      },
      { preconnect: originalFetch.preconnect },
    );
    const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
      fetchWithLostResponse,
    );
    try {
      const view = renderPane({
        hostConfig: createTestHostConfig({ autoProvisionIdentity: true }),
      });
      await waitFor(
        () => {
          expect(registrationCount).toBe(1);
          expect(getPaneStatusText(view)).toMatch(/userId:\s*none/);
        },
        { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
      );
      await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);

      const manager = within(await openIdentityManagerFromPane(view));
      fireEvent.click(await manager.findByRole("button", { name: "Register" }));
      await manager.findByText(
        DEVICE_UNKNOWN_MESSAGE,
        {},
        { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
      );
      const addDeviceButton = await manager.findByRole(
        "button",
        { name: "Add This Device" },
        { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
      );
      fireEvent.click(addDeviceButton);
      if (retry) {
        await waitFor(
          () => {
            expect(failedChallengeCount).toBe(1);
            expect(getPaneStatusText(view)).toMatch(/userId:\s*none/);
          },
          { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
        );
        fireEvent.click(
          await manager.findByRole(
            "button",
            { name: "Add This Device" },
            { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
          ),
        );
      }
      await waitFor(
        () => {
          expect(registeredUserId).not.toBeNull();
          expect(getPaneStatusText(view)).toContain(
            `userId: ${registeredUserId}`,
          );
          expect(getPaneStatusText(view)).not.toMatch(/session:\s*none/);
        },
        { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
      );
      expect(registrationCount).toBe(2);
      expect(registrationStatuses).toEqual([200, 409]);
      await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);
      const explorer = await openExplorer(view);
      await waitFor(
        () => {
          expect(getExplorerContainerItem(explorer, "Trash")).toBeTruthy();
        },
        { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
      );
      await waitForPaneRuntimeToSettle(PANE_LONG_ASYNC_TEST_TIMEOUT_MS);
      view.unmount();
    } finally {
      fetchSpy.mockRestore();
    }
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 3,
);
