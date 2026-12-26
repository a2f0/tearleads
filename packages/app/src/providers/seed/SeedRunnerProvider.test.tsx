import { afterEach, expect, test } from "bun:test";
import type { Tearleads } from "@tearleads/client-sdk";
import { act, render, waitFor } from "@testing-library/react";
import { AppLayoutTestProviders } from "../../../test/helpers/appLayoutTestProviders";
import {
  MOCK_SERVER_RESET_TIMEOUT_MS,
  useTestApiAppHandlers,
} from "../../../test/helpers/msw/server";
import {
  cleanupPaneTestEnvironment,
  createTestHostConfig,
  PANE_ASYNC_TEST_TIMEOUT_MS,
} from "../../../test/helpers/paneTestUtils";
import { APP_HOST_PROFILES } from "../../host/AppHostConfig";
import { DualPaneProvider, PaneSideProvider } from "../../shell/pane/dual-pane";
import { PaneProvider } from "../../shell/pane/runtime/PaneProvider";
import {
  getFavoritesStorageKey,
  getSeededFavoritesMarkerKey,
  loadLocalFavorites,
} from "../../stores/favorites/localFavoritesStorage";
import { AppRuntimeProvider } from "../AppRuntimeProvider";
import { useIdentity } from "../identity/IdentityProvider";
import { useLogEntries } from "../logging/LogProvider";
import { useTearleads } from "../sdk/TearleadsProvider";
import {
  type SeedRunnerContextValue,
  useSeedRunner,
} from "./SeedRunnerProvider";
import { isSeedRunnerBusy } from "./seedRunnerMachine";
import { SEED_RUN_TRACE_PATTERN } from "./seedRunTrace";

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
      logMessages: readonly string[];
      runner: SeedRunnerContextValue | null;
      sdk: Tearleads | null;
    } = {
      createNewIdentity: null,
      logMessages: [],
      runner: null,
      sdk: null,
    };

    function Probe() {
      probe.runner = useSeedRunner();
      probe.sdk = useTearleads();
      probe.createNewIdentity = useIdentity().createIdentity;
      probe.logMessages = useLogEntries().map((entry) => entry.message);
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
        expect(probe.runner ? isSeedRunnerBusy(probe.runner.state) : true).toBe(
          false,
        );
      },
      { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
    );
    expect(probe.runner?.state).toMatchObject({ status: "completed" });

    expect(probe.logMessages).toContain("Activity: system-monitor.seed");
    const structuredSeedLines = probe.logMessages
      .filter((message) => message.startsWith("Seed: seed run="))
      .map((message) => message.slice("Seed: ".length));
    expect(structuredSeedLines.length).toBeGreaterThanOrEqual(4);
    for (const line of structuredSeedLines) {
      expect(line).toMatch(SEED_RUN_TRACE_PATTERN);
    }
    expect(structuredSeedLines).toContain(
      "seed run=2 kind=sync-refusals phase=started",
    );
    expect(structuredSeedLines).toContain(
      "seed run=2 kind=sync-refusals summary remote=false collaborator=false fixtures=17",
    );
    expect(
      structuredSeedLines.some((line) =>
        line.startsWith(
          "seed run=2 kind=sync-refusals result=completed durationMs=",
        ),
      ),
    ).toBe(true);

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

test(
  "SeedRunnerProvider holds local-only seeding until post-registration sign-in finishes",
  async () => {
    let verifyStarted = false;
    let releaseVerify = () => {};
    const verifyReleased = new Promise<void>((resolve) => {
      releaseVerify = resolve;
    });
    useTestApiAppHandlers({
      holdRequest: (request) => {
        if (new URL(request.url).pathname === "/auth/verify") {
          verifyStarted = true;
          return verifyReleased;
        }
        return undefined;
      },
    });

    const hostConfig = createTestHostConfig({
      autoProvisionIdentity: true,
      profile: APP_HOST_PROFILES.demo,
    });

    const probe: {
      runner: SeedRunnerContextValue | null;
      sdk: Tearleads | null;
    } = {
      runner: null,
      sdk: null,
    };

    function Probe() {
      probe.runner = useSeedRunner();
      probe.sdk = useTearleads();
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

    try {
      await waitFor(
        () => {
          expect(verifyStarted).toBe(true);
          expect(probe.sdk?.session.defaultOrganizationId).toBeTruthy();
          expect(probe.sdk?.session.pendingInitialSignIn).toBe(true);
          expect(probe.sdk?.session.isAuthenticated).toBe(false);
        },
        { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
      );

      // Registration committed the personal org, but /auth/verify has not
      // landed yet; starting a local-only seed here would lose its writer
      // scope when sign-in finishes and rotates the session boundary.
      expect(probe.runner?.canRunSyncRefusalsLocalOnly).toBe(false);
      expect(probe.runner?.syncRefusalsLocalBlockedReason).toBe(
        "Waiting for account sign-in to finish.",
      );

      act(() => {
        releaseVerify();
      });

      await waitFor(
        () => {
          expect(probe.runner?.canRunSyncRefusalsLocalOnly).toBe(true);
        },
        { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
      );
      expect(probe.sdk?.session.isAuthenticated).toBe(true);
      expect(probe.sdk?.session.pendingInitialSignIn).toBe(false);

      act(() => {
        probe.runner?.startSyncRefusalsSeed({ includeRemote: false });
      });

      await waitFor(
        () => {
          expect(
            probe.runner ? isSeedRunnerBusy(probe.runner.state) : true,
          ).toBe(false);
        },
        { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
      );
      expect(probe.runner?.state).toMatchObject({ status: "completed" });
    } finally {
      releaseVerify();
      view.unmount();
    }
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);

test(
  "SeedRunnerProvider aborts an active seed run on logout with the same fingerprint",
  async () => {
    useTestApiAppHandlers();
    const hostConfig = createTestHostConfig({
      autoProvisionIdentity: true,
      profile: APP_HOST_PROFILES.demo,
    });

    const probe: {
      runner: SeedRunnerContextValue | null;
      sdk: Tearleads | null;
    } = {
      runner: null,
      sdk: null,
    };

    function Probe() {
      probe.runner = useSeedRunner();
      probe.sdk = useTearleads();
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

    try {
      await waitFor(
        () => {
          expect(probe.sdk?.session.isAuthenticated).toBe(true);
          expect(probe.runner?.canRunSyncRefusalsLocalOnly).toBe(true);
        },
        { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
      );

      const fingerprint = probe.sdk?.identity.signingFingerprint ?? "";
      expect(fingerprint.length).toBeGreaterThan(0);

      act(() => {
        probe.runner?.startSyncRefusalsSeed({ includeRemote: false });
      });
      expect(probe.runner?.state.status).toBe("running");

      await act(async () => {
        await probe.sdk?.session.logout();
      });

      expect(probe.sdk?.identity.signingFingerprint).toBe(fingerprint);
      expect(probe.sdk?.session.isAuthenticated).toBe(false);
      await waitFor(
        () => {
          expect(probe.runner?.state).toEqual({ status: "idle" });
        },
        { timeout: PANE_ASYNC_TEST_TIMEOUT_MS },
      );
      expect(loadLocalFavorites(getFavoritesStorageKey(fingerprint))).toEqual(
        [],
      );
      expect(
        localStorage.getItem(getSeededFavoritesMarkerKey(fingerprint)),
      ).toBeNull();
    } finally {
      view.unmount();
    }
  },
  PANE_ASYNC_TEST_TIMEOUT_MS,
);
