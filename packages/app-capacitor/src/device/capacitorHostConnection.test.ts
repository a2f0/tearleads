import { afterEach, expect, mock, test } from "bun:test";
import type { ConnectionStatus } from "@capacitor/network";

const fixture: {
  getStatus: () => Promise<ConnectionStatus>;
  listeners: {
    networkStatusChange?: (status: ConnectionStatus) => void;
    pause?: () => void;
    resume?: () => void;
  };
  removed: number;
} = {
  getStatus: () => Promise.resolve({ connected: true, connectionType: "wifi" }),
  listeners: {},
  removed: 0,
};

function addAppListener(event: "pause" | "resume", listener: () => void) {
  fixture.listeners[event] = listener;
  return Promise.resolve({
    remove: () => {
      fixture.removed += 1;
      return Promise.resolve();
    },
  });
}

function addNetworkListener(
  event: "networkStatusChange",
  listener: (status: ConnectionStatus) => void,
) {
  fixture.listeners[event] = listener;
  return Promise.resolve({
    remove: () => {
      fixture.removed += 1;
      return Promise.resolve();
    },
  });
}

mock.module("@capacitor/app", () => ({ App: { addListener: addAppListener } }));
mock.module("@capacitor/network", () => ({
  Network: {
    addListener: addNetworkListener,
    getStatus: () => fixture.getStatus(),
  },
}));

const { subscribeCapacitorHostConnection } = await import(
  "./capacitorHostConnection"
);

afterEach(() => {
  fixture.getStatus = () =>
    Promise.resolve({ connected: true, connectionType: "wifi" });
  fixture.listeners = {};
  fixture.removed = 0;
});

test("reports native pause, resume, and real transport changes", async () => {
  const events: string[] = [];
  const unsubscribe = subscribeCapacitorHostConnection((event) => {
    events.push(event);
  });
  await Promise.resolve();

  fixture.listeners.pause?.();
  fixture.listeners.resume?.();
  fixture.listeners.networkStatusChange?.({
    connected: true,
    connectionType: "cellular",
  });
  expect(events).toEqual(["suspended", "resumed", "path-changed"]);

  unsubscribe();
  fixture.listeners.pause?.();
  fixture.listeners.networkStatusChange?.({
    connected: true,
    connectionType: "wifi",
  });
  await Promise.resolve();
  expect(events).toHaveLength(3);
  expect(fixture.removed).toBe(3);
});

test("ignores repeated Android capability updates on the same path", async () => {
  const events: string[] = [];
  const unsubscribe = subscribeCapacitorHostConnection((event) => {
    events.push(event);
  });
  await Promise.resolve();

  fixture.listeners.networkStatusChange?.({
    connected: true,
    connectionType: "wifi",
  });
  fixture.listeners.networkStatusChange?.({
    connected: true,
    connectionType: "wifi",
  });
  expect(events).toEqual([]);

  // Switching to cellular fires once, then repeated cellular broadcasts do not.
  fixture.listeners.networkStatusChange?.({
    connected: true,
    connectionType: "cellular",
  });
  fixture.listeners.networkStatusChange?.({
    connected: true,
    connectionType: "cellular",
  });
  expect(events).toEqual(["path-changed"]);

  unsubscribe();
});

test("ignores offline drops and emits path-changed when connectivity returns", async () => {
  const events: string[] = [];
  const unsubscribe = subscribeCapacitorHostConnection((event) => {
    events.push(event);
  });
  await Promise.resolve();

  fixture.listeners.networkStatusChange?.({
    connected: false,
    connectionType: "none",
  });
  fixture.listeners.networkStatusChange?.({
    connected: false,
    connectionType: "none",
  });
  expect(events).toEqual([]);

  fixture.listeners.networkStatusChange?.({
    connected: true,
    connectionType: "wifi",
  });
  expect(events).toEqual(["path-changed"]);

  unsubscribe();
});

test("emits path-changed when an unvalidated network becomes validated", async () => {
  fixture.getStatus = () =>
    Promise.resolve({ connected: false, connectionType: "wifi" });
  const events: string[] = [];
  const unsubscribe = subscribeCapacitorHostConnection((event) => {
    events.push(event);
  });
  await Promise.resolve();

  // Repeated unvalidated Wi-Fi broadcasts stay silent.
  fixture.listeners.networkStatusChange?.({
    connected: false,
    connectionType: "wifi",
  });
  expect(events).toEqual([]);

  // Completing captive-portal / Android validation refreshes once.
  fixture.listeners.networkStatusChange?.({
    connected: true,
    connectionType: "wifi",
  });
  expect(events).toEqual(["path-changed"]);

  // Dropping validation on the same transport does not bounce sync.
  fixture.listeners.networkStatusChange?.({
    connected: false,
    connectionType: "wifi",
  });
  expect(events).toEqual(["path-changed"]);

  unsubscribe();
});

test("keeps live network state if initial getStatus resolves late or rejects", async () => {
  let resolveInitialStatus: ((status: ConnectionStatus) => void) | undefined;
  fixture.getStatus = () =>
    new Promise<ConnectionStatus>((resolve) => {
      resolveInitialStatus = resolve;
    });

  const events: string[] = [];
  const unsubscribe = subscribeCapacitorHostConnection((event) => {
    events.push(event);
  });

  // Live change arrives before getStatus() resolves, seeding cellular.
  fixture.listeners.networkStatusChange?.({
    connected: true,
    connectionType: "cellular",
  });
  // Late initial seed with stale wifi must not overwrite cellular.
  resolveInitialStatus?.({ connected: true, connectionType: "wifi" });
  await Promise.resolve();

  // Another cellular broadcast is still deduplicated against the live state.
  fixture.listeners.networkStatusChange?.({
    connected: true,
    connectionType: "cellular",
  });
  expect(events).toEqual([]);

  // Switching to wifi emits path-changed.
  fixture.listeners.networkStatusChange?.({
    connected: true,
    connectionType: "wifi",
  });
  expect(events).toEqual(["path-changed"]);
  unsubscribe();

  // Rejection of getStatus() is handled cleanly and still deduplicates after seed.
  fixture.getStatus = () => Promise.reject(new Error("plugin unavailable"));
  const fallbackEvents: string[] = [];
  const unsubscribeFallback = subscribeCapacitorHostConnection((event) => {
    fallbackEvents.push(event);
  });
  await Promise.resolve();

  fixture.listeners.networkStatusChange?.({
    connected: true,
    connectionType: "wifi",
  });
  fixture.listeners.networkStatusChange?.({
    connected: true,
    connectionType: "wifi",
  });
  fixture.listeners.networkStatusChange?.({
    connected: true,
    connectionType: "cellular",
  });
  expect(fallbackEvents).toEqual(["path-changed"]);
  unsubscribeFallback();
});
