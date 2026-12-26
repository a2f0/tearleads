import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Capacitor } from "@capacitor/core";
import type { ConnectionStatus } from "@capacitor/network";
import {
  INITIAL_NETWORK_PATH_STATE,
  type NetworkPathEvent,
  type NetworkPathState,
  transitionNetworkPathState,
} from "./capacitorHostConnectionState";

const fixture: {
  getStatus: () => Promise<ConnectionStatus>;
  getStatusCalls: number;
  listeners: {
    networkStatusChange?: (status: ConnectionStatus) => void;
    pause?: () => void;
    resume?: () => void;
  };
  platform: "android" | "ios";
  removed: number;
} = {
  getStatus: () => Promise.resolve({ connected: true, connectionType: "wifi" }),
  getStatusCalls: 0,
  listeners: {},
  platform: "android",
  removed: 0,
};

function makeHandle() {
  return Promise.resolve({
    remove: () => {
      fixture.removed += 1;
      return Promise.resolve();
    },
  });
}

function addAppListener(event: "pause" | "resume", listener: () => void) {
  fixture.listeners[event] = listener;
  return makeHandle();
}

function addNetworkListener(
  event: "networkStatusChange",
  listener: (status: ConnectionStatus) => void,
) {
  fixture.listeners[event] = listener;
  return makeHandle();
}

async function flushAsync(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

mock.module("@capacitor/app", () => ({ App: { addListener: addAppListener } }));
mock.module("@capacitor/network", () => ({
  Network: {
    addListener: addNetworkListener,
    getStatus: () => {
      fixture.getStatusCalls += 1;
      return fixture.getStatus();
    },
  },
}));

const {
  createCapacitorHostConnectionSubscriber,
  subscribeCapacitorHostConnection,
} = await import("./capacitorHostConnection");

let platformSpy: ReturnType<typeof spyOn> | null = null;

beforeEach(() => {
  platformSpy = spyOn(Capacitor, "getPlatform").mockImplementation(
    () => fixture.platform,
  );
});

afterEach(() => {
  platformSpy?.mockRestore();
  platformSpy = null;
  fixture.getStatus = () =>
    Promise.resolve({ connected: true, connectionType: "wifi" });
  fixture.getStatusCalls = 0;
  fixture.listeners = {};
  fixture.platform = "android";
  fixture.removed = 0;
});

const WIFI_VALIDATED: ConnectionStatus = {
  connected: true,
  connectionType: "wifi",
};
const WIFI_UNVALIDATED: ConnectionStatus = {
  connected: false,
  connectionType: "wifi",
};
const CELLULAR_VALIDATED: ConnectionStatus = {
  connected: true,
  connectionType: "cellular",
};
const UNKNOWN_CONNECTED: ConnectionStatus = {
  connected: false,
  connectionType: "unknown",
};
const OFFLINE: ConnectionStatus = {
  connected: false,
  connectionType: "none",
};

function subscribeForTest() {
  const events: string[] = [];
  const unsubscribe = subscribeCapacitorHostConnection((event) => {
    events.push(event);
  });
  return { events, unsubscribe };
}

test("transitionNetworkPathState covers every state and event transition", () => {
  const onlineWifiValidated: NetworkPathState = {
    connectionType: "wifi",
    status: "online",
    validated: true,
  };
  const onlineWifiUnvalidated: NetworkPathState = {
    connectionType: "wifi",
    status: "online",
    validated: false,
  };
  const onlineCellular: NetworkPathState = {
    connectionType: "cellular",
    status: "online",
    validated: true,
  };
  const onlineUnknownTransport: NetworkPathState = {
    connectionType: "unknown",
    status: "online",
    validated: false,
  };
  const offlineState: NetworkPathState = { status: "offline" };

  const cases: ReadonlyArray<
    readonly [
      name: string,
      from: NetworkPathState,
      type: NetworkPathEvent["type"],
      connection: ConnectionStatus,
      expectedState: NetworkPathState,
      emitPathChanged: boolean,
    ]
  > = [
    [
      "unknown + seeded(wifi) records baseline without emitting",
      INITIAL_NETWORK_PATH_STATE,
      "seeded",
      WIFI_VALIDATED,
      onlineWifiValidated,
      false,
    ],
    [
      "unknown + seeded(offline) records offline without emitting",
      INITIAL_NETWORK_PATH_STATE,
      "seeded",
      OFFLINE,
      offlineState,
      false,
    ],
    [
      "unknown + seeded(unknown transport) treats non-none as online",
      INITIAL_NETWORK_PATH_STATE,
      "seeded",
      UNKNOWN_CONNECTED,
      onlineUnknownTransport,
      false,
    ],
    [
      "offline ignores late seeded event",
      offlineState,
      "seeded",
      WIFI_VALIDATED,
      offlineState,
      false,
    ],
    [
      "online ignores late seeded event",
      onlineWifiValidated,
      "seeded",
      CELLULAR_VALIDATED,
      onlineWifiValidated,
      false,
    ],
    [
      "unknown + changed(online) fails open and emits once",
      INITIAL_NETWORK_PATH_STATE,
      "changed",
      WIFI_VALIDATED,
      onlineWifiValidated,
      true,
    ],
    [
      "unknown + changed(offline) transitions quietly",
      INITIAL_NETWORK_PATH_STATE,
      "changed",
      OFFLINE,
      offlineState,
      false,
    ],
    [
      "offline + changed(offline) stays quiet",
      offlineState,
      "changed",
      OFFLINE,
      offlineState,
      false,
    ],
    [
      "offline + changed(unknown transport) emits path-changed",
      offlineState,
      "changed",
      UNKNOWN_CONNECTED,
      onlineUnknownTransport,
      true,
    ],
    [
      "online(wifi, validated) deduplicates identical broadcast",
      onlineWifiValidated,
      "changed",
      WIFI_VALIDATED,
      onlineWifiValidated,
      false,
    ],
    [
      "online(wifi, validated -> unvalidated) updates without emitting",
      onlineWifiValidated,
      "changed",
      WIFI_UNVALIDATED,
      onlineWifiUnvalidated,
      false,
    ],
    [
      "online(wifi, unvalidated) deduplicates identical broadcast",
      onlineWifiUnvalidated,
      "changed",
      WIFI_UNVALIDATED,
      onlineWifiUnvalidated,
      false,
    ],
    [
      "online(wifi, unvalidated -> validated) emits path-changed",
      onlineWifiUnvalidated,
      "changed",
      WIFI_VALIDATED,
      onlineWifiValidated,
      true,
    ],
    [
      "online(wifi -> unknown transport) emits path-changed",
      onlineWifiValidated,
      "changed",
      UNKNOWN_CONNECTED,
      onlineUnknownTransport,
      true,
    ],
    [
      "online(wifi -> cellular) emits path-changed",
      onlineWifiValidated,
      "changed",
      CELLULAR_VALIDATED,
      onlineCellular,
      true,
    ],
    [
      "online(wifi) + changed(offline) drops quietly",
      onlineWifiValidated,
      "changed",
      OFFLINE,
      offlineState,
      false,
    ],
  ];

  for (const [
    name,
    from,
    type,
    connection,
    expectedState,
    emitPathChanged,
  ] of cases) {
    const result = transitionNetworkPathState(from, { connection, type });
    expect(result, name).toEqual({ emitPathChanged, state: expectedState });
  }
});

test("reports native pause, resume, and real transport changes on Android", async () => {
  const { events, unsubscribe } = subscribeForTest();
  await flushAsync();

  fixture.listeners.pause?.();
  fixture.listeners.resume?.();
  fixture.listeners.networkStatusChange?.(CELLULAR_VALIDATED);
  expect(events).toEqual(["suspended", "resumed", "path-changed"]);

  unsubscribe();
  fixture.listeners.pause?.();
  fixture.listeners.networkStatusChange?.(WIFI_VALIDATED);
  await flushAsync();
  expect(events).toHaveLength(3);
  expect(fixture.removed).toBe(3);
});

test("ignores repeated Android capability updates on the same path", async () => {
  const { events, unsubscribe } = subscribeForTest();
  await flushAsync();

  fixture.listeners.networkStatusChange?.(WIFI_VALIDATED);
  fixture.listeners.networkStatusChange?.(WIFI_VALIDATED);
  expect(events).toEqual([]);

  // Switching to cellular fires once, then repeated cellular broadcasts do not.
  fixture.listeners.networkStatusChange?.(CELLULAR_VALIDATED);
  fixture.listeners.networkStatusChange?.(CELLULAR_VALIDATED);
  expect(events).toEqual(["path-changed"]);

  unsubscribe();
});

test("ignores offline drops and emits path-changed when connectivity returns", async () => {
  const { events, unsubscribe } = subscribeForTest();
  await flushAsync();

  fixture.listeners.networkStatusChange?.(OFFLINE);
  fixture.listeners.networkStatusChange?.(OFFLINE);
  expect(events).toEqual([]);

  fixture.listeners.networkStatusChange?.(WIFI_VALIDATED);
  expect(events).toEqual(["path-changed"]);

  unsubscribe();
});

test("emits path-changed when an unvalidated Android network becomes validated", async () => {
  fixture.getStatus = () => Promise.resolve(WIFI_UNVALIDATED);
  const { events, unsubscribe } = subscribeForTest();
  await flushAsync();

  // Repeated unvalidated Wi-Fi broadcasts stay silent.
  fixture.listeners.networkStatusChange?.(WIFI_UNVALIDATED);
  expect(events).toEqual([]);

  // Completing captive-portal / Android validation refreshes once.
  fixture.listeners.networkStatusChange?.(WIFI_VALIDATED);
  expect(events).toEqual(["path-changed"]);

  // Dropping validation on the same transport does not bounce sync.
  fixture.listeners.networkStatusChange?.(WIFI_UNVALIDATED);
  expect(events).toEqual(["path-changed"]);

  unsubscribe();
});

test("fails open before initial getStatus resolves and ignores stale seed", async () => {
  let resolveInitialStatus: ((status: ConnectionStatus) => void) | undefined;
  fixture.getStatus = () =>
    new Promise<ConnectionStatus>((resolve) => {
      resolveInitialStatus = resolve;
    });

  const { events, unsubscribe } = subscribeForTest();

  // Live change arrives before getStatus() resolves: fails open once on cellular.
  fixture.listeners.networkStatusChange?.(CELLULAR_VALIDATED);
  expect(events).toEqual(["path-changed"]);

  // Late initial seed with stale wifi must not overwrite cellular.
  resolveInitialStatus?.(WIFI_VALIDATED);
  await flushAsync();

  // Subsequent identical cellular broadcast stays deduplicated.
  fixture.listeners.networkStatusChange?.(CELLULAR_VALIDATED);
  expect(events).toEqual(["path-changed"]);

  // Switching to wifi emits path-changed.
  fixture.listeners.networkStatusChange?.(WIFI_VALIDATED);
  expect(events).toEqual(["path-changed", "path-changed"]);
  unsubscribe();
});

test("fails open once and deduplicates subsequent repeats when getStatus rejects", async () => {
  fixture.getStatus = () => Promise.reject(new Error("plugin unavailable"));
  const { events, unsubscribe } = subscribeForTest();
  await flushAsync();

  fixture.listeners.networkStatusChange?.(WIFI_VALIDATED);
  fixture.listeners.networkStatusChange?.(WIFI_VALIDATED);
  expect(events).toEqual(["path-changed"]);

  fixture.listeners.networkStatusChange?.(CELLULAR_VALIDATED);
  expect(events).toEqual(["path-changed", "path-changed"]);
  unsubscribe();
});

test("refreshes every reachable change on iOS without seeding getStatus", () => {
  fixture.platform = "ios";
  const { events, unsubscribe } = subscribeForTest();

  expect(fixture.getStatusCalls).toBe(0);

  // Same-transport reachability transitions still refresh WKWebView on iOS.
  fixture.listeners.networkStatusChange?.(WIFI_VALIDATED);
  fixture.listeners.networkStatusChange?.(WIFI_VALIDATED);
  expect(events).toEqual(["path-changed", "path-changed"]);

  // Offline drops still do not bounce sync.
  fixture.listeners.networkStatusChange?.(OFFLINE);
  expect(events).toEqual(["path-changed", "path-changed"]);

  unsubscribe();
});

test("defers suspended during exit-grace window when shouldDeferSuspend returns true and cancels on resume", async () => {
  let defer = true;
  const events: string[] = [];
  const subscribe = createCapacitorHostConnectionSubscriber({
    shouldDeferSuspend: () => defer,
    suspendGraceMs: 25,
  });
  const unsubscribe = subscribe((event) => {
    events.push(event);
  });
  await flushAsync();

  // Pause defers suspended until grace window elapses.
  fixture.listeners.pause?.();
  expect(events).toEqual([]);
  await new Promise((resolve) => setTimeout(resolve, 45));
  expect(events).toEqual(["suspended"]);

  // Resume before grace window elapses cancels the deferred suspend.
  fixture.listeners.pause?.();
  fixture.listeners.resume?.();
  expect(events).toEqual(["suspended", "resumed"]);
  await new Promise((resolve) => setTimeout(resolve, 45));
  expect(events).toEqual(["suspended", "resumed"]);

  // When disabled (shouldDeferSuspend returns false), pause emits suspended immediately.
  defer = false;
  fixture.listeners.pause?.();
  expect(events).toEqual(["suspended", "resumed", "suspended"]);

  // Unsubscribe clears any pending deferred timer.
  defer = true;
  fixture.listeners.pause?.();
  unsubscribe();
  await new Promise((resolve) => setTimeout(resolve, 45));
  expect(events).toEqual(["suspended", "resumed", "suspended"]);
});
