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
import { AppRuntimeProvider } from "../AppRuntimeProvider";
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

    // Identity change aborts the active run (entering `settling`) and returns
    // to `idle` only once its cleanup finishes — ignoring any stale banner and
    // restoring sync mode cleanly.
    await waitFor(
      () => {
        expect(probe.sdk?.identity.signingFingerprint).not.toBe(
          firstFingerprint,
        );
        expect(probe.runner?.state.status).toBe("idle");
        expect(probe.sdk?.session.syncEnabled).toBe(true);
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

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

test("AppRuntimeProvider mounts SeedRunnerProvider without PaneSideProvider on single-pane app hosts", () => {
  const hostConfig = createTestHostConfig();
  const singlePaneProbe: { runner: SeedRunnerContextValue | null } = {
    runner: null,
  };

  function SinglePaneProbe() {
    singlePaneProbe.runner = useSeedRunner();
    return null;
  }

  const view = render(
    <AppRuntimeProvider hostConfig={hostConfig}>
      <SinglePaneProbe />
    </AppRuntimeProvider>,
  );

  expect(singlePaneProbe.runner).not.toBeNull();
  expect(singlePaneProbe.runner?.peerSharingSupported).toBe(false);
  expect(singlePaneProbe.runner?.verifiedPeerUserId).toBeNull();
  expect(singlePaneProbe.runner?.state.status).toBe("idle");

  view.unmount();
});
