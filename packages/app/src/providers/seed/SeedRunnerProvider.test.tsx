import { afterEach, expect, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import { act, render, waitFor } from "@testing-library/react";
import { AppLayoutTestProviders } from "../../../test/helpers/appLayoutTestProviders";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../test/helpers/msw/server";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  PANE_ASYNC_TEST_TIMEOUT_MS,
} from "../../../test/helpers/paneTestUtils";
import { APP_HOST_PROFILES } from "../../host/AppHostConfig";
import { DualPaneProvider, PaneSideProvider } from "../../shell/pane/dual-pane";
import { PaneProvider } from "../../shell/pane/runtime/PaneProvider";
import { useIdentity } from "../identity/IdentityProvider";
import { useTearleads } from "../sdk/TearleadsProvider";
import {
  type SeedRunnerContextValue,
  useSeedRunner,
} from "./SeedRunnerProvider";

afterEach(async () => {
  await cleanupPaneTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "SeedRunnerProvider aborts and resets on identity change, ignores stale runId completions, and allows a fresh run",
  async () => {
    const hostConfig = createTestHostConfig({
      autoProvisionIdentity: true,
      profile: APP_HOST_PROFILES.demo,
    });

    const probe: {
      createNewIdentity: (() => Promise<boolean>) | null;
      runner: SeedRunnerContextValue | null;
      sdk: Tearleads | null;
    } = {
      createNewIdentity: null,
      runner: null,
      sdk: null,
    };

    function Probe() {
      probe.runner = useSeedRunner();
      probe.sdk = useTearleads();
      probe.createNewIdentity = useIdentity().createIdentity;
      return null;
    }

    const view = render(
      <AppLayoutTestProviders>
        <DualPaneProvider>
          <PaneSideProvider side="left">
            <PaneProvider hostConfig={hostConfig}>
              <Probe />
            </PaneProvider>
          </PaneSideProvider>
        </DualPaneProvider>
      </AppLayoutTestProviders>,
    );

    await waitFor(
      () => {
        expect(probe.runner?.canRunSyncRefusalsLocalOnly).toBe(true);
        expect(probe.sdk?.identity.signingFingerprint).toBeTruthy();
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    const firstFingerprint = probe.sdk?.identity.signingFingerprint;
    expect(probe.sdk?.session.syncEnabled).toBe(true);

    // Start a run, then immediately switch identity before it settles.
    act(() => {
      probe.runner?.startSyncRefusalsSeed({ includeRemote: false });
    });
    expect(probe.runner?.state.status).toBe("running");

    await act(async () => {
      await probe.createNewIdentity?.();
    });

    // Identity change aborts the active run and resets the machine to idle;
    // any late settlement from the old runId is ignored.
    await waitFor(
      () => {
        expect(probe.sdk?.identity.signingFingerprint).not.toBe(
          firstFingerprint,
        );
        expect(probe.runner?.state.status).toBe("idle");
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    // Wait a tick for the aborted first run's rejection to flush and confirm
    // the stale runId neither transitions state nor strands sync off.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(probe.runner?.state.status).toBe("idle");
    expect(probe.sdk?.session.syncEnabled).toBe(true);

    // A new run under the replacement identity starts and completes cleanly.
    await waitFor(
      () => {
        expect(probe.runner?.canRunSyncRefusalsLocalOnly).toBe(true);
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    act(() => {
      probe.runner?.startSyncRefusalsSeed({ includeRemote: false });
    });

    await waitFor(
      () => {
        expect(probe.runner?.state.status).toBe("completed");
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    view.unmount();
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
