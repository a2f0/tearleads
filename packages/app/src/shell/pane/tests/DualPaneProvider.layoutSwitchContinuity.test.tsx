import { afterEach, expect, test } from "bun:test";
import type { NavigationMode } from "@tearleads/windowing";
import { act, render, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { AppLayoutTestProviders } from "../../../../test/helpers/appLayoutTestProviders";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  PANE_ASYNC_TEST_TIMEOUT_MS,
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
} from "../../../../test/helpers/pane/paneTestUtils";
import { APP_HOST_PROFILES } from "../../../host/AppHostConfig";
import {
  type SeedRunnerContextValue,
  useSeedRunner,
} from "../../../providers/seed/SeedRunnerProvider";
import { DualPaneProvider, PaneSideProvider, useDualPane } from "../dual-pane";
import { PaneProvider } from "../runtime/PaneProvider";
import { Pane } from "../shell/Pane";

afterEach(async () => {
  await cleanupPaneTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "hoisted peer identity links and in-flight seed runs survive windowed, tablet split, and narrow peer switches",
  async () => {
    const hostConfig = createTestHostConfig({
      autoProvisionIdentity: true,
      profile: {
        ...APP_HOST_PROFILES.demo,
        features: {
          ...APP_HOST_PROFILES.demo.features,
          seedPeerIdentities: false,
        },
      },
    });

    interface DualPaneObservation {
      readonly leftIdentityLink: string | null;
      readonly leftUserId: string | null;
      readonly rightIdentityLink: string | null;
      readonly rightUserId: string | null;
    }

    const observations: DualPaneObservation[] = [];
    const probe: {
      leftSeedRunner: SeedRunnerContextValue | null;
      seedUnmounts: number;
    } = {
      leftSeedRunner: null,
      seedUnmounts: 0,
    };

    function DualPaneObserver() {
      const { leftIdentityLink, leftUserId, rightIdentityLink, rightUserId } =
        useDualPane();
      useEffect(() => {
        observations.push({
          leftIdentityLink,
          leftUserId,
          rightIdentityLink,
          rightUserId,
        });
      }, [leftIdentityLink, leftUserId, rightIdentityLink, rightUserId]);
      return null;
    }

    function LeftSeedProbe() {
      probe.leftSeedRunner = useSeedRunner();
      useEffect(() => {
        return () => {
          probe.seedUnmounts += 1;
        };
      }, []);
      return null;
    }

    function Harness({
      mode,
      routedHiddenLeft = false,
      routedHiddenRight = false,
    }: {
      readonly mode: NavigationMode;
      readonly routedHiddenLeft?: boolean;
      readonly routedHiddenRight?: boolean;
    }) {
      return (
        <AppLayoutTestProviders navigationMode={mode}>
          <DualPaneProvider>
            <DualPaneObserver />
            <PaneSideProvider side="left">
              <PaneProvider hostConfig={hostConfig}>
                <LeftSeedProbe />
                <Pane
                  className="pane pane-left"
                  routedClassName="pane-left"
                  routedHidden={routedHiddenLeft}
                  routedLauncherPlacement="bottom"
                  routedVisible
                  routing="memory"
                />
              </PaneProvider>
            </PaneSideProvider>
            <PaneSideProvider side="right">
              <PaneProvider hostConfig={hostConfig}>
                <Pane
                  className="pane pane-right"
                  routedClassName="pane-right"
                  routedHidden={routedHiddenRight}
                  routedLauncherPlacement="bottom"
                  routedVisible
                  routing="memory"
                />
              </PaneProvider>
            </PaneSideProvider>
          </DualPaneProvider>
        </AppLayoutTestProviders>
      );
    }

    const view = render(<Harness mode="windowed" />);

    await waitFor(
      () => {
        const latest = observations.at(-1);
        expect(latest?.leftUserId).toBeTruthy();
        expect(latest?.rightUserId).toBeTruthy();
        expect(latest?.leftIdentityLink).toBeTruthy();
        expect(latest?.rightIdentityLink).toBeTruthy();
        expect(probe.leftSeedRunner?.canRunSyncRefusalsLocalOnly).toBe(true);
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );

    const baseline = observations.at(-1);
    if (!baseline) throw new Error("Expected baseline dual-pane observation.");
    const observationStartIndex = observations.length;

    // Start a seed run in windowed mode, then toggle through tablet split,
    // narrow peer switch (hiding Peer 1 while showing Peer 2), and back to
    // windowed mode while the run is in flight.
    act(() => {
      probe.leftSeedRunner?.startSyncRefusalsSeed({ includeRemote: false });
    });
    expect(probe.leftSeedRunner?.state.status).toBe("running");

    view.rerender(<Harness mode="routed" />);
    view.rerender(<Harness mode="routed" routedHiddenLeft />);
    view.rerender(<Harness mode="routed" routedHiddenRight />);
    view.rerender(<Harness mode="windowed" />);

    await waitFor(
      () => {
        expect(probe.leftSeedRunner?.state.status).not.toBe("running");
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    expect(probe.leftSeedRunner?.state).toMatchObject({ status: "completed" });

    // Switching layouts or hiding a peer must never unmount the seed runner
    // or clear/republish either peer's user ID or identity link.
    expect(probe.seedUnmounts).toBe(0);
    for (const entry of observations.slice(observationStartIndex)) {
      expect(entry).toEqual(baseline);
    }

    view.unmount();
  },
  PANE_LONG_ASYNC_TEST_TIMEOUT_MS,
);
