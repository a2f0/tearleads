import { expect, spyOn } from "bun:test";
import type { EngineClient, Tearleads } from "@tearleads/client-sdk";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import invariant from "invariant";
import { useEffect } from "react";
import type { AppHostConfig } from "../../../src/host/AppHostConfig";
import { useIdentityEngineClient } from "../../../src/providers/engine/useIdentityEngineClient";
import { useTearleads } from "../../../src/providers/sdk/TearleadsProvider";
import { useDeviceFirstContainerContents } from "../../../src/stores/device-first/DeviceFirstProvider";
import {
  waitForAppTestRuntimeQuiet,
  waitForAppTestRuntimeToSettle,
} from "../appRuntimeIdle";
import {
  interact,
  selectContainerAndWaitForItemTable,
  waitForSinglePaneProvisioning,
} from "../dual-pane/dualPaneCore";
import {
  createChildContainer,
  createNoteInContainer,
  openExplorer,
} from "../dual-pane/dualPaneExplorerKit";
import { waitForPersonalBootstrap } from "../identity/waitForPersonalBootstrap";
import { listProxiedApiRequests } from "../msw/server";
import { documentSyncIntentCounts } from "../proxiedApiRequestMetrics";
import { requestPath } from "./dualPaneRequestSummary";
import {
  type EngineClientRef,
  getLifecycleConnectionGeneration,
  isLifecycleConnected,
  resolveEngineClient,
  trackEngineLifecycle,
} from "./paneLifecycleConnection";
import {
  createTestHostConfig,
  renderPane,
  waitForPaneRuntimeToSettle,
} from "./paneTestUtils";

export {
  type EngineClientRef,
  getLifecycleConnectionGeneration,
  trackEngineLifecycle,
};

export async function waitForLifecycleDisconnect(
  sdk: Tearleads,
  engineClient?: EngineClientRef,
): Promise<void> {
  const client = resolveEngineClient(engineClient);
  if (client) {
    await waitFor(
      async () => {
        const res = await client.dispatch({ method: "syncStatus" });
        expect(res.kind).toBe("syncStatus");
        if (res.kind === "syncStatus") {
          const state = res.status.realtimeState;
          const tracker = trackEngineLifecycle(client);
          if (tracker) tracker.lastState = state;
          expect(state === "disconnected" || state === "closed").toBe(true);
        }
      },
      { timeout: 20_000 },
    );
    return;
  }
  await waitFor(() => expect(sdk.events.connected).toBe(false));
}

export async function listLifecyclePendingWritesCount(
  sdk: Tearleads,
  engineClient?: EngineClientRef,
): Promise<number> {
  const client = resolveEngineClient(engineClient);
  if (client) {
    const res = await client.dispatch({ method: "listPendingWrites" });
    return res.kind === "pendingWrites" ? res.result.totalCount : 0;
  }
  return (await sdk.containerContents.documentQueries().listPendingWrites())
    .length;
}

type ContainerStore = ReturnType<
  typeof useDeviceFirstContainerContents
>["containerStore"];

function SdkProbe({
  capture,
  captureContainerStore,
  captureEngineClient,
}: {
  capture: (sdk: Tearleads) => void;
  captureContainerStore: (store: ContainerStore) => void;
  captureEngineClient: (client: EngineClient | null) => void;
}) {
  const sdk = useTearleads();
  const { containerStore } = useDeviceFirstContainerContents();
  useEffect(
    () => captureContainerStore(containerStore),
    [captureContainerStore, containerStore],
  );
  const engineClient = useIdentityEngineClient();
  useEffect(() => capture(sdk), [capture, sdk]);
  useEffect(() => {
    trackEngineLifecycle(engineClient);
    captureEngineClient(engineClient);
  }, [captureEngineClient, engineClient]);
  return null;
}

export function renderLifecyclePane(
  hostConfig: AppHostConfig = createTestHostConfig({
    autoProvisionIdentity: true,
  }),
  options: Pick<
    Parameters<typeof renderPane>[0] & {},
    "address" | "legalTermsAgreement"
  > = {},
) {
  let current: Tearleads | undefined;
  let currentContainerStore: ContainerStore | undefined;
  let currentEngineClient: EngineClient | null = null;
  const view = renderPane({
    ...options,
    hostConfig,
    children: (
      <SdkProbe
        capture={(sdk) => {
          current = sdk;
        }}
        captureContainerStore={(store) => {
          currentContainerStore = store;
        }}
        captureEngineClient={(client) => {
          currentEngineClient = client;
        }}
      />
    ),
  });
  // The page of an address has no desktop around it.
  const pane =
    options.address === undefined
      ? view.container.querySelector<HTMLElement>(".pane")
      : view.container;
  invariant(pane, "Expected lifecycle pane");
  return {
    containerStore: () => {
      invariant(currentContainerStore, "Expected mounted container store");
      return currentContainerStore;
    },
    engineClient: () => currentEngineClient,
    pane,
    view,
    sdk: () => {
      invariant(current, "Expected mounted SDK");
      return current;
    },
  };
}

export async function waitForLifecycleConnection(
  sdk: Tearleads,
  generation: number,
  engineClient?: EngineClientRef,
) {
  if (engineClient) {
    await waitFor(
      async () => {
        const client = resolveEngineClient(engineClient);
        expect(client).not.toBeNull();
        invariant(client, "Expected lifecycle EngineClient");
        const tracker = trackEngineLifecycle(client);
        const connected = await isLifecycleConnected(sdk, client);
        expect(connected).toBe(true);
        expect(tracker?.ackCount ?? 0).toBeGreaterThanOrEqual(generation);
      },
      { timeout: 20_000 },
    );
    await waitForPaneRuntimeToSettle();
    return;
  }
  await waitFor(() => {
    expect(sdk.events.connected).toBe(true);
    expect(sdk.events.connectionGeneration).toBe(generation);
    expect(sdk.events.pendingConnectAttempt).toBeUndefined();
  });
  await waitForPaneRuntimeToSettle();
}

/**
 * Waits for the tree crawl an acknowledged connection starts. Its second lane
 * query follows local work the runtime-settle helper cannot see, so a
 * measurement that ended between the two queries would miss the second.
 */
export async function waitForLifecycleTreeCrawl(
  sdk: Tearleads,
  engineClient?: EngineClientRef,
) {
  if (engineClient) {
    await waitFor(
      async () => {
        const client = resolveEngineClient(engineClient);
        expect(client).not.toBeNull();
        invariant(client, "Expected lifecycle EngineClient");
        const res = await client.dispatch({ method: "syncStatus" });
        expect(res.kind).toBe("syncStatus");
        if (res.kind === "syncStatus") {
          expect(res.status.treeReady).toBe(true);
          expect(res.status.pendingHttpRequestId).toBeNull();
        }
      },
      { timeout: 20_000 },
    );
    return;
  }
  await waitFor(
    () =>
      expect(
        sdk.deviceFirst.open().containerStore.getSnapshot().hydrating,
      ).toBeUndefined(),
    { timeout: 20_000 },
  );
}

/** Two folders, each with one note that is named after it. */
export async function seedLifecycleTree(pane: HTMLElement) {
  await waitForSinglePaneProvisioning(pane);
  await waitForPersonalBootstrap();
  await openExplorer(pane);
  for (const name of ["Canary A", "Canary B"]) {
    await createChildContainer(pane, name);
    await createNoteInContainer(pane, name, `Note in ${name}`);
  }
  await selectContainerAndWaitForItemTable(pane, "/");
  await waitForPaneRuntimeToSettle();
}

export async function expectLifecycleNotes(pane: HTMLElement) {
  for (const name of ["Canary A", "Canary B"]) {
    const table = await selectContainerAndWaitForItemTable(pane, name);
    await within(table).findByRole(
      "button",
      { name: `Note in ${name}` },
      { timeout: 20_000 },
    );
  }
  await selectContainerAndWaitForItemTable(pane, "/");
}

/**
 * Observe, never invoke, the catch-up listing the SDK starts when the
 * socket's real acknowledgement advances the connection generation.
 */
export function observeReconnectSweep(
  sdk: Tearleads,
  engineClient?: EngineClient | null,
) {
  if (engineClient) {
    trackEngineLifecycle(engineClient);
    return {
      [Symbol.dispose]: () => {},
      wait: async () => {
        await waitForLifecycleTreeCrawl(sdk, engineClient);
        await waitForPaneRuntimeToSettle();
      },
    };
  }
  const sweep = spyOn(
    sdk.deviceFirst.open().reconciler,
    "reconcileAcknowledgedConnection",
  );
  return {
    [Symbol.dispose]: () => sweep.mockRestore(),
    wait: async () => {
      await waitFor(() => expect(sweep).toHaveBeenCalledTimes(1));
      const result = sweep.mock.results[0];
      invariant(
        result?.type === "return",
        "Expected a reconnect sweep promise",
      );
      await act(async () => {
        await result.value;
      });
      await waitForPaneRuntimeToSettle();
    },
  };
}

export async function setLifecycleNetworkMode(
  pane: HTMLElement,
  offline: boolean,
) {
  await interact(() => {
    fireEvent.contextMenu(
      within(pane).getByRole("region", { name: "System status" }),
      {
        clientX: 30,
        clientY: 30,
      },
    );
  });
  await interact(() => {
    fireEvent.click(
      within(document.body).getByRole("button", {
        name: offline ? "Force Offline" : "Use Automatic Network",
      }),
    );
  });
}

export function expectLifecycleReads(
  requests: ReturnType<typeof listProxiedApiRequests>,
) {
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.every((request) => request.status === 200)).toBe(true);
  expect(documentSyncIntentCounts(requests).writeBearing).toBe(0);
  // No replayed intents, registration, login or provisioning may hide in a
  // reconnect/restart slice. A ticket is transport setup, not a data mutation.
  expect(
    requests.filter(
      (request) =>
        request.method !== "GET" &&
        ![
          /^\/auth\/ws-ticket$/u,
          /^\/containers\/(parent-lanes|documents|writer-projections)\/query$/u,
          /^\/documents\/(pulls|writer-projections)\/query$/u,
          /^\/documents\/[^/]+\/sync$/u,
        ].some(
          (pattern) =>
            request.method === "POST" && pattern.test(requestPath(request.url)),
        ),
    ),
  ).toEqual([]);
}

/**
 * How long `waitForLifecycleQuiet` waits before it fails. Most of its tests
 * have 60 seconds for everything, and it has to fail before they do.
 */
const LIFECYCLE_QUIET_TIMEOUT_MS = 30_000;

async function waitForLifecycleQuietWindow(quietMs: number, state: string) {
  const start = listProxiedApiRequests().length;
  const isQuiet = await waitForAppTestRuntimeQuiet({
    quietMs,
    timeoutMs: LIFECYCLE_QUIET_TIMEOUT_MS,
  });
  if (isQuiet) return;
  // Name what kept arriving, so a failure is not a bare test timeout. What was
  // still running is in the log.
  const answered = listProxiedApiRequests()
    .slice(start)
    .map((request) => `${request.method} ${requestPath(request.url)}`);
  throw new Error(
    `The runtime did not ${state}, see "App runtime settle timed out" in the log. Answered meanwhile: ${answered.join(", ")}`,
  );
}

/**
 * Waits until in-flight requests and pending engine sync work have drained for
 * a short quiet span (`50ms`), pumping React commits in between. Use this for
 * intermediate setup and teardown transitions whose next step waits on a
 * positive condition; keep {@link waitForLifecycleQuiet} before assertions
 * that check request counts, absence of late requests, or stability of UI
 * states across the 250ms bootstrap/pull polls.
 */
export function waitForLifecycleSettled() {
  return waitForLifecycleQuietWindow(50, "settle");
}

/**
 * Waits until the runtime is settled and no request has completed for the
 * `500ms` span `expectNoLateLifecycleRequests` checks, covering delayed
 * follow-up work (such as the 250ms bootstrap and provisioned-pull polls)
 * before request-count, request-volume, or stability assertions.
 */
export function waitForLifecycleQuiet() {
  return waitForLifecycleQuietWindow(500, "become quiet");
}

/** Detect a measurement that stopped before delayed follow-up work began. */
export async function expectNoLateLifecycleRequests() {
  const count = listProxiedApiRequests().length;
  await act(async () => {
    // Span the 250ms system-container bootstrap poll, as the other pane canaries do.
    expect(
      await waitForAppTestRuntimeToSettle({
        apiQuietMs: 500,
        timeoutMs: 20_000,
      }),
    ).toBe(true);
  });
  // Name what arrived late, so a failure says which work was still pending.
  expect(
    listProxiedApiRequests()
      .slice(count)
      .map((request) => `${request.method} ${requestPath(request.url)}`),
  ).toEqual([]);
}

export async function unmountLifecyclePane(
  fixture: Omit<ReturnType<typeof renderLifecyclePane>, "engineClient"> & {
    readonly engineClient?: ReturnType<
      typeof renderLifecyclePane
    >["engineClient"];
  },
) {
  const client = fixture.engineClient?.() ?? null;
  fixture.view.unmount();
  // Let the real provider's deferred disposal run before another runtime opens.
  await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  if (client) {
    await waitFor(
      async () => {
        expect(await isLifecycleConnected(fixture.sdk(), client)).toBe(false);
      },
      { timeout: 10_000 },
    );
  } else {
    expect(fixture.sdk().events.connected).toBe(false);
  }
  await waitForPaneRuntimeToSettle();
}
