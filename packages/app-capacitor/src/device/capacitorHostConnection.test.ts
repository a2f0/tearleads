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

const { subscribeCapacitorHostConnection } = await import(
  "./capacitorHostConnection"
);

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

  const cases: ReadonlyArray<{
    readonly emitPathChanged: boolean;
    readonly event: NetworkPathEvent;
    readonly expectedState: NetworkPathState;
    readonly from: NetworkPathState;
    readonly name: string;
  }> = [
    {
      emitPathChanged: false,
      event: { connection: WIFI_VALIDATED, type: "seeded" },
      expectedState: onlineWifiValidated,
      from: INITIAL_NETWORK_PATH_STATE,
      name: "unknown + seeded(wifi) records baseline without emitting",
    },
    {
      emitPathChanged: false,
      event: { connection: OFFLINE, type: "seeded" },
      expectedState: offlineState,
      from: INITIAL_NETWORK_PATH_STATE,
      name: "unknown + seeded(offline) records offline without emitting",
    },
    {
      emitPathChanged: false,
      event: { connection: UNKNOWN_CONNECTED, type: "seeded" },
      expectedState: onlineUnknownTransport,
      from: INITIAL_NETWORK_PATH_STATE,
      name: "unknown + seeded(unknown transport) treats non-none as online",
    },
    {
      emitPathChanged: false,
      event: { connection: WIFI_VALIDATED, type: "seeded" },
      expectedState: offlineState,
      from: offlineState,
      name: "offline ignores late seeded event",
    },
    {
      emitPathChanged: false,
      event: { connection: CELLULAR_VALIDATED, type: "seeded" },
      expectedState: onlineWifiValidated,
      from: onlineWifiValidated,
      name: "online ignores late seeded event",
    },
    {
      emitPathChanged: true,
      event: { connection: WIFI_VALIDATED, type: "changed" },
      expectedState: onlineWifiValidated,
      from: INITIAL_NETWORK_PATH_STATE,
      name: "unknown + changed(online) fails open and emits once",
    },
    {
      emitPathChanged: false,
      event: { connection: OFFLINE, type: "changed" },
      expectedState: offlineState,
      from: INITIAL_NETWORK_PATH_STATE,
      name: "unknown + changed(offline) transitions quietly",
    },
    {
      emitPathChanged: false,
      event: { connection: OFFLINE, type: "changed" },
      expectedState: offlineState,
      from: offlineState,
      name: "offline + changed(offline) stays quiet",
    },
    {
      emitPathChanged: true,
      event: { connection: UNKNOWN_CONNECTED, type: "changed" },
      expectedState: onlineUnknownTransport,
      from: offlineState,
      name: "offline + changed(unknown transport) emits path-changed",
    },
    {
      emitPathChanged: false,
      event: { connection: WIFI_VALIDATED, type: "changed" },
      expectedState: onlineWifiValidated,
      from: onlineWifiValidated,
      name: "online(wifi, validated) deduplicates identical broadcast",
    },
    {
      emitPathChanged: false,
      event: { connection: WIFI_UNVALIDATED, type: "changed" },
      expectedState: onlineWifiUnvalidated,
      from: onlineWifiValidated,
      name: "online(wifi, validated -> unvalidated) updates without emitting",
    },
    {
      emitPathChanged: false,
      event: { connection: WIFI_UNVALIDATED, type: "changed" },
      expectedState: onlineWifiUnvalidated,
      from: onlineWifiUnvalidated,
      name: "online(wifi, unvalidated) deduplicates identical broadcast",
    },
    {
      emitPathChanged: true,
      event: { connection: WIFI_VALIDATED, type: "changed" },
      expectedState: onlineWifiValidated,
      from: onlineWifiUnvalidated,
      name: "online(wifi, unvalidated -> validated) emits path-changed",
    },
    {
      emitPathChanged: true,
      event: { connection: UNKNOWN_CONNECTED, type: "changed" },
      expectedState: onlineUnknownTransport,
      from: onlineWifiValidated,
      name: "online(wifi -> unknown transport) emits path-changed",
    },
    {
      emitPathChanged: true,
      event: { connection: CELLULAR_VALIDATED, type: "changed" },
      expectedState: onlineCellular,
      from: onlineWifiValidated,
      name: "online(wifi -> cellular) emits path-changed",
    },
    {
      emitPathChanged: false,
      event: { connection: OFFLINE, type: "changed" },
      expectedState: offlineState,
      from: onlineWifiValidated,
      name: "online(wifi) + changed(offline) drops quietly",
    },
  ];

  for (const testCase of cases) {
    const result = transitionNetworkPathState(testCase.from, testCase.event);
    expect(result, testCase.name).toEqual({
      emitPathChanged: testCase.emitPathChanged,
      state: testCase.expectedState,
    });
  }
});

test("reports native pause, resume, and real transport changes on Android", async () => {
  const events: string[] = [];
  const unsubscribe = subscribeCapacitorHostConnection((event) => {
    events.push(event);
  });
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
  const events: string[] = [];
  const unsubscribe = subscribeCapacitorHostConnection((event) => {
    events.push(event);
  });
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
  const events: string[] = [];
  const unsubscribe = subscribeCapacitorHostConnection((event) => {
    events.push(event);
  });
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
  const events: string[] = [];
  const unsubscribe = subscribeCapacitorHostConnection((event) => {
    events.push(event);
  });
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

  const events: string[] = [];
  const unsubscribe = subscribeCapacitorHostConnection((event) => {
    events.push(event);
  });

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
  const events: string[] = [];
  const unsubscribe = subscribeCapacitorHostConnection((event) => {
    events.push(event);
  });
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
  const events: string[] = [];
  const unsubscribe = subscribeCapacitorHostConnection((event) => {
    events.push(event);
  });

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
