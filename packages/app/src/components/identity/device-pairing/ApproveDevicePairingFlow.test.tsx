import { afterEach, expect, test } from "bun:test";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { interact } from "../../../../test/helpers/dual-pane/dualPaneCore";
import {
  approvePairing,
  expectPlatforms,
  pairInstall,
  signedIn,
  TIMEOUT,
} from "../../../../test/helpers/identity/removedInstallKit";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../../test/helpers/msw/server";
import { requestPath } from "../../../../test/helpers/pane/dualPaneRequestSummary";
import { renderLifecyclePane } from "../../../../test/helpers/pane/paneLifecycleTestUtils";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
  waitForPaneRuntimeToSettle,
} from "../../../../test/helpers/pane/paneTestUtils";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

function memoryInstallConfig(promptAccountName: boolean) {
  return createTestHostConfig({
    autoProvisionIdentity: true,
    promptAccountName,
    reopenableEngineVaults: false,
  });
}

async function createApprover() {
  const created = renderLifecyclePane(memoryInstallConfig(false));
  await waitFor(() => expect(signedIn(created)).toBe(true), TIMEOUT);
  await waitForPaneRuntimeToSettle();
  return created;
}

/** The new device says that it is a web browser, and the user knows better. */
async function correctPlatform(): Promise<void> {
  const platform = await screen.findByRole<HTMLSelectElement>(
    "combobox",
    { name: "Platform" },
    TIMEOUT,
  );
  expect(platform.value).toBe("web");
  await interact(() => {
    fireEvent.change(platform, { target: { value: "android" } });
  });
}

test(
  "a platform that the approver corrects is the one in the Devices list",
  async () => {
    useTestApiAppHandlers();
    const created = await createApprover();
    const paired = renderLifecyclePane(memoryInstallConfig(true));
    await pairInstall(paired, created, correctPlatform);
    await expectPlatforms(created, ["Android app", "Web browser"]);
    await expectPlatforms(paired, ["Android app", "Web browser"]);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);

test(
  "a correction without an answer is named, and the device is paired",
  async () => {
    let changes = 0;
    let losesSecondChange = false;
    useTestApiAppHandlers({
      rewriteResponse: async (request, response) => {
        if (
          !losesSecondChange ||
          request.method !== "PUT" ||
          requestPath(request.url) !== "/auth/device-state"
        ) {
          return response;
        }
        changes += 1;
        return changes === 2 ? new Response(null, { status: 503 }) : response;
      },
    });
    const created = await createApprover();
    const paired = renderLifecyclePane(memoryInstallConfig(true));
    const pairing = { name: "Pair this device" };
    fireEvent.click(
      await within(paired.pane).findByRole("button", pairing, TIMEOUT),
    );
    await approvePairing(paired, created, async () => {
      await correctPlatform();
      losesSecondChange = true;
    });
    await screen.findByText(/may not have been\s+saved/, {}, TIMEOUT);
    expect(changes).toBe(2);
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);
