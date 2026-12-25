import { afterEach, beforeEach, expect, jest, mock, test } from "bun:test";
import type { UserSystemContainer } from "@tearleads/app-domain/stores/systemContainers";
import type {
  ContainerContentsStore,
  ContainerNode,
} from "@tearleads/client-sdk";
import { act, cleanup, renderHook } from "@testing-library/react";
import {
  PROVISIONED_PULL_INTERVAL_MS,
  PROVISIONED_PULL_TICK_LIMIT,
} from "./provisionedPullMachine";
import { useProvisionedSystemContainerPull } from "./systemContainerSyncEffects";

beforeEach(() => {
  jest.useFakeTimers();
});

afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

// Far more effect runs than one organization's poll may ever pull for.
const SEQUENCES = 45;
const TRASH_SLOT = "provisioned-trash-slot";
type RefreshRootLaneOptions = Parameters<
  ContainerContentsStore["refreshRootLane"]
>[0];

function trashSystemContainer(): UserSystemContainer {
  return {
    icon: "theme:trash",
    kind: "trash",
    name: "Trash",
    provisionedAtOrganizationCreation: true,
    systemSlot: TRASH_SLOT,
  };
}

function trashNode(): ContainerNode {
  return {
    icon: "theme:trash",
    id: "trash-container",
    kind: "container",
    name: "Trash",
    organizationId: "org-1",
    parentId: "root-1",
    syncState: {
      category: null,
      lastError: null,
      pendingAttachmentBytes: 0,
      pendingAttachmentCount: 0,
      pendingUpdateCount: 0,
      refusalCode: null,
      status: "synced",
    },
    systemSlot: TRASH_SLOT,
  };
}

function pullProps(store: ContainerContentsStore) {
  return {
    currentOrganizationId: "org-1",
    currentRootContainerId: "root-1",
    enabled: true,
    isAuthenticated: true,
    log: mock((_message: string) => {}),
    logError: () => {},
    online: true,
    snapshotReady: true,
    store,
    systemContainers: [trashSystemContainer()],
  };
}

const flush = async () => {
  await act(async () => {
    for (let turn = 0; turn < 6; turn += 1) {
      await Promise.resolve();
    }
  });
};

async function advance(ms: number): Promise<void> {
  await act(async () => {
    jest.advanceTimersByTime(ms);
  });
  await flush();
}

/** Advance fake intervals until the poll gives up and logs `expected` times. */
async function waitForLog(log: ReturnType<typeof mock>, expected = 1) {
  await flush();
  for (let tick = 0; tick <= PROVISIONED_PULL_TICK_LIMIT; tick += 1) {
    if (log.mock.calls.length >= expected) return;
    await advance(PROVISIONED_PULL_INTERVAL_MS);
  }
  expect(log).toHaveBeenCalledTimes(expected);
}

function createPullStore(
  options: {
    readonly getNodes?: () => ContainerNode[];
    readonly refreshLocalContainers?: () => Promise<void>;
    readonly refreshRootLane?: (
      options?: RefreshRootLaneOptions,
    ) => Promise<boolean>;
  } = {},
) {
  const refreshLocalContainers =
    options.refreshLocalContainers ?? (() => Promise.resolve());
  const refreshRootLane =
    options.refreshRootLane ??
    mock((_options?: RefreshRootLaneOptions) => Promise.resolve(true));
  const store = {
    getSnapshot: () => ({
      nodes: options.getNodes ? options.getNodes() : [],
      ready: true,
    }),
    refreshLocalContainers,
    refreshRootLane,
  } as unknown as ContainerContentsStore;
  return { refreshLocalContainers, refreshRootLane, store };
}

function renderPull(initialProps: ReturnType<typeof pullProps>) {
  return renderHook(
    (hookProps: ReturnType<typeof pullProps>) =>
      useProvisionedSystemContainerPull(hookProps),
    { initialProps },
  );
}

// #3288: an account registered without a Trash (the CLI's `register` before
// it passed the app's provisioned containers) polled the root lane every
// 250 ms for ten seconds on every load, 40 parent-lane requests. The poll now
// stops after two listings and names the slot it could not find.
test("a provisioned-container poll that never finds its slot stops after two listings and logs the slot", async () => {
  const { refreshRootLane, store } = createPullStore();
  const props = pullProps(store);
  const { unmount } = renderPull(props);
  await waitForLog(props.log);
  // Another tick would have sent a third listing by now, had the poll gone on.
  await advance(300);
  unmount();

  expect(refreshRootLane).toHaveBeenCalledTimes(2);
  expect(props.log.mock.calls).toEqual([
    [
      `System bootstrap: Trash (${TRASH_SLOT}) under root root-1 did not appear after 2 root-lane listing(s); stopped polling for it.`,
    ],
  ]);
});

// A pull the store could not list (offline, not initialized) sends no request,
// so it does not spend the listing budget; the tick budget still bounds it.
test("a provisioned-container pull that could not list does not spend the listing budget", async () => {
  let unlisted = 3;
  const refreshRootLane = mock((_options?: RefreshRootLaneOptions) => {
    unlisted -= 1;
    return Promise.resolve(unlisted < 0);
  });
  const { store } = createPullStore({ refreshRootLane });
  const props = pullProps(store);
  const { unmount } = renderPull(props);
  await waitForLog(props.log);
  await advance(300);
  unmount();

  expect(refreshRootLane).toHaveBeenCalledTimes(5);
  expect(props.log).toHaveBeenCalledTimes(1);
});

// The store defers a pull made while the live runtime is offline and resolves
// it as listed without sending anything, so the poll waits for the runtime
// instead of spending its listings there.
test("a provisioned-container poll waits while the live runtime is offline", async () => {
  const refreshLocalContainers = mock(() => Promise.resolve());
  const { refreshRootLane, store } = createPullStore({
    refreshLocalContainers,
  });
  const props = { ...pullProps(store), online: false };
  const { rerender, unmount } = renderPull(props);
  await flush();
  await advance(300);
  // The local surface needs no network, so it still runs.
  expect(refreshLocalContainers).toHaveBeenCalledTimes(1);
  expect(refreshRootLane).not.toHaveBeenCalled();

  rerender({ ...props, online: true });
  await waitForLog(props.log);
  unmount();
  expect(refreshRootLane).toHaveBeenCalledTimes(2);
});

// A store that replaces a superseded one is a new listing path, so it gets its
// own budget.
test("a provisioned-container poll starts a new budget for a new store", async () => {
  const first = createPullStore().store;
  const second = createPullStore().store;
  const props = pullProps(first);
  const { rerender, unmount } = renderPull(props);
  await waitForLog(props.log);
  rerender({ ...props, store: second });
  await waitForLog(props.log, 2);
  unmount();
  expect(first.refreshRootLane).toHaveBeenCalledTimes(2);
  expect(second.refreshRootLane).toHaveBeenCalledTimes(2);
});

// The provider is not remounted across re-runs of the hook (a new
// systemContainers identity, the root id adopted after reconciliation, an org
// switch, a logout and login), so the budget is per organization for the
// whole load: re-running the hook does not start the poll over.
test("re-running the provisioned-container pull does not restart one organization's spent poll", async () => {
  const { refreshRootLane, store } = createPullStore();
  const props = pullProps(store);
  const { rerender, unmount } = renderPull(props);
  // Each rerender hands the effect a fresh systemContainers reference, which
  // cleans up the running sequence and starts another.
  await flush();
  for (let sequence = 1; sequence < SEQUENCES; sequence += 1) {
    rerender({ ...props, systemContainers: [trashSystemContainer()] });
    await flush();
  }
  expect(refreshRootLane).toHaveBeenCalledTimes(2);
  expect(props.log).toHaveBeenCalledTimes(1);

  // Another organization's poll has its own budget: it is not starved.
  rerender({
    ...props,
    currentOrganizationId: "org-2",
    systemContainers: [trashSystemContainer()],
  });
  await flush();
  unmount();
  expect(refreshRootLane).toHaveBeenCalledTimes(3);
});

test("provisioned-container pull stops once the active root child lane hydrates the slot", async () => {
  let nodes: ContainerNode[] = [];
  const refreshRootLane = mock(async (_options?: RefreshRootLaneOptions) => {
    nodes = [trashNode()];
    return true;
  });
  // The local surface does not yield the slot here, so the remote fallback poll runs.
  const { store } = createPullStore({
    getNodes: () => nodes,
    refreshRootLane,
  });
  const { unmount } = renderPull(pullProps(store));

  await flush();
  await advance(650);
  unmount();

  expect(refreshRootLane).toHaveBeenCalledTimes(1);
  expect(refreshRootLane.mock.calls[0]).toEqual([
    { includeActiveRootChildLane: true },
  ]);
});

// Option 1 (instant Trash surfacing): when the provisioned container is already in
// local SQLite (persistRegistrationBootstrap wrote it in the same flow), the local
// re-read surfaces it and the remote root-lane pull must never run — that is what
// makes the Trash appear instantly, with zero server round-trip, on both the
// personal (registration) and custom (createOrganization) org paths.
test("provisioned-container pull skips the remote poll when the local surface yields the slot", async () => {
  let nodes: ContainerNode[] = [];
  // The local surface fills the provisioned slot from SQLite.
  const refreshLocalContainers = mock(() => {
    nodes = [trashNode()];
    return Promise.resolve();
  });
  const { refreshRootLane, store } = createPullStore({
    getNodes: () => nodes,
    refreshLocalContainers,
  });
  const { unmount } = renderPull(pullProps(store));

  // Let the async local surface resolve and the fallback decision run; give the
  // 250ms interval room to have ticked, had one ever been started.
  await flush();
  await advance(650);
  unmount();

  expect(refreshLocalContainers.mock.calls.length).toBeGreaterThanOrEqual(1);
  // The slot surfaced locally, so no server round-trip is ever issued.
  expect(refreshRootLane).toHaveBeenCalledTimes(0);
});

test("provisioned-container pull continues until the shared organization slot appears despite a matching name", async () => {
  const nodes: ContainerNode[] = [
    {
      ...trashNode(),
      id: "foreign-metadata",
      name: "Organization Metadata",
      organizationId: "foreign-org",
      parentId: null,
      systemSlot: "opaque-org-metadata-slot",
    },
    {
      ...trashNode(),
      id: "foreign-root",
      name: "/",
      organizationId: "foreign-org",
      parentId: null,
      systemSlot: null,
    },
    {
      ...trashNode(),
      id: "foreign-trash",
      organizationId: "foreign-org",
      parentId: "foreign-root",
      systemSlot: "opaque-founder-trash-slot",
    },
  ];
  const { refreshRootLane, store } = createPullStore({
    getNodes: () => nodes,
  });
  const { unmount } = renderPull({
    ...pullProps(store),
    currentOrganizationId: "foreign-org",
    currentRootContainerId: "viewer-home-root",
  });

  await flush();
  await advance(320);
  unmount();

  expect(refreshRootLane).toHaveBeenCalled();
});

// Regression: a slow network must not let interval ticks pile up concurrent
// root-lane pulls and burn the attempt budget before the first request answers.
// With a pull that never settles the in-flight guard must keep every later tick
// from firing, so only the opening pull is ever issued.
test("provisioned-container pull does not fire concurrently while one is in flight", async () => {
  // Never settles: the in-flight guard is the only thing that can stop the
  // interval from issuing more pulls.
  const refreshRootLane = mock(
    (_options?: RefreshRootLaneOptions) => new Promise<boolean>(() => {}),
  );
  const { store } = createPullStore({ refreshRootLane });
  const { unmount } = renderPull(pullProps(store));

  // Let several 250ms interval ticks elapse while the opening pull is still
  // pending; each must be skipped by the in-flight guard.
  await flush();
  await advance(900);
  unmount();

  // Only the synchronous opening pull ran — no tick added a concurrent request.
  expect(refreshRootLane).toHaveBeenCalledTimes(1);
});

// Pulls stay sequential across sequences: a cleaned-up run's pull still in
// flight holds off the next run's, however many runs start meanwhile, so
// re-runs during one slow request cannot stack requests past the budget.
test("a cancelled sequence's pull in flight holds off the next sequence's pulls", async () => {
  const resolvers: Array<(value: boolean) => void> = [];
  const refreshRootLane = mock(
    (_options?: RefreshRootLaneOptions) =>
      new Promise<boolean>((resolve) => {
        resolvers.push(resolve);
      }),
  );
  // The slot never surfaces (locally or remotely), so each sequence opens a pull.
  const { store } = createPullStore({ refreshRootLane });
  const props = pullProps(store);
  const { rerender, unmount } = renderPull(props);

  // Sequence A opens its pull (after the async local surface); it stays in flight.
  await flush();
  expect(refreshRootLane).toHaveBeenCalledTimes(1);

  // Cancel A and start more sequences while A's pull is still pending: none of
  // them opens a pull of its own. (Each run's opening tick counts against the
  // forty-tick bound, so stay well under it.)
  for (let sequence = 1; sequence < 10; sequence += 1) {
    rerender({ ...props, systemContainers: [trashSystemContainer()] });
    await flush();
  }
  await advance(320);
  expect(refreshRootLane).toHaveBeenCalledTimes(1);

  // A's pull resolves: the running sequence's next tick opens the second and
  // last listing, and its in-flight guard holds while that one is pending.
  resolvers[0]?.(true);
  await flush();
  await advance(PROVISIONED_PULL_INTERVAL_MS);
  expect(refreshRootLane).toHaveBeenCalledTimes(2);
  await advance(320);
  unmount();

  expect(refreshRootLane).toHaveBeenCalledTimes(2);
});
