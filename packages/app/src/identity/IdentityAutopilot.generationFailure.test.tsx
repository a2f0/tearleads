import { afterEach, expect, spyOn, test } from "bun:test";
import { waitFor } from "@testing-library/react";
import { AppTestRuntimeScopeProbe } from "../../test/helpers/appRuntimeIdle";
import { testEngineIdentityKeys } from "../../test/helpers/engine/testEngineIdentityKeys";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../test/helpers/msw/server";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
} from "../../test/helpers/pane/paneTestUtils";
import { PaneWindowingTestProvider } from "../../test/helpers/pane/paneWindowingTestProvider";
import { renderEmptyDesktop } from "../../test/helpers/renderEmptyDesktop";
import { DeveloperModeProvider } from "../providers/developer-mode/DeveloperModeProvider";
import { DualPaneProvider, PaneSideProvider } from "../shell/pane/dual-pane";
import { PaneProvider } from "../shell/pane/runtime/PaneProvider";
import { useAutoProvisioningStatus } from "./autoProvisioningStatus";
import { useAccountBootstrapProgress } from "./onboarding/useAccountBootstrapProgress";

afterEach(cleanupPaneTestEnvironment, MOCK_SERVER_RESET_TIMEOUT_MS);

function ProvisioningProbe() {
  const { generation } = useAutoProvisioningStatus();
  const progress = useAccountBootstrapProgress();
  return (
    <output data-testid="provisioning">
      {`${generation.status}|${progress?.title ?? "none"}`}
    </output>
  );
}

test(
  "a failed automatic key generation is reported instead of spinning",
  async () => {
    const generate = spyOn(testEngineIdentityKeys, "create").mockRejectedValue(
      new Error("entropy unavailable"),
    );
    try {
      const view = renderEmptyDesktop(
        <PaneWindowingTestProvider>
          <DeveloperModeProvider>
            <DualPaneProvider>
              <PaneSideProvider side="left">
                <PaneProvider
                  hostConfig={createTestHostConfig({
                    autoProvisionIdentity: true,
                  })}
                >
                  <AppTestRuntimeScopeProbe />
                  <ProvisioningProbe />
                </PaneProvider>
              </PaneSideProvider>
            </DualPaneProvider>
          </DeveloperModeProvider>
        </PaneWindowingTestProvider>,
      );

      await waitFor(
        () => {
          expect(view.getByTestId("provisioning").textContent).toBe(
            "failed|none",
          );
        },
        { timeout: PANE_LONG_ASYNC_TEST_TIMEOUT_MS },
      );
      expect(generate).toHaveBeenCalled();
      view.unmount();
    } finally {
      generate.mockRestore();
    }
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS * 2,
);
