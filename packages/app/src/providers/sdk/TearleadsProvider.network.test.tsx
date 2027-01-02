import { afterEach, expect, test } from "bun:test";
import {
  createBrowserNetworkStatusSource,
  type NetworkListener,
  type NetworkStatusSource,
} from "@tearleads/client-sdk";
import { act, cleanup, waitFor } from "@testing-library/react";
import { renderTearleadsProvider } from "../../../test/helpers/providers/renderTearleadsProvider";

afterEach(() => {
  cleanup();
  globalThis.localStorage.clear();
});

const ONLINE: NetworkStatusSource = {
  getOnline: () => true,
  subscribe: () => () => {},
};

/** The SDK on a host whose connectivity comes from this source. */
function mountWithSource(source: NetworkStatusSource) {
  return renderTearleadsProvider({ createNetworkStatus: () => source });
}

function dispatch(...events: ReadonlyArray<"offline" | "online">) {
  act(() => {
    for (const event of events) window.dispatchEvent(new Event(event));
  });
}

test("seeds and tracks SDK connectivity from an injected network status source", () => {
  const listeners = new Set<NetworkListener>();
  // The source reports offline while happy-dom's navigator.onLine is true: this
  // is the Capacitor Android case, where the native source must win over the
  // WebView's navigator.onLine seed.
  let sourceOnline = false;
  let disposed = false;
  const { tearleads, unmount } = mountWithSource({
    getOnline: () => sourceOnline,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      disposed = true;
    },
  });

  // Seeded from the source, overriding the constructor's navigator.onLine read.
  expect(tearleads.network.online).toBe(false);

  // A later native connectivity change propagates to the SDK.
  act(() => {
    sourceOnline = true;
    for (const listener of listeners) {
      listener(true);
    }
  });
  expect(tearleads.network.online).toBe(true);

  unmount();
  expect(disposed).toBe(true);
  expect(listeners.size).toBe(0);
});

test("falls back to window online/offline events when no source is injected", () => {
  const { logged, tearleads } = renderTearleadsProvider();

  // happy-dom seeds navigator.onLine as true.
  expect(tearleads.network.online).toBe(true);
  dispatch("offline");
  expect(tearleads.network.online).toBe(false);
  dispatch("online");
  expect(tearleads.network.online).toBe(true);
  expect(logged().filter((line) => line.startsWith("Network o"))).toEqual([
    "Network offline",
    "Network online",
  ]);
});

test.each([
  // The Capacitor case: a native OS-backed source reporting online. Once bound,
  // a failed backend request must not strand the device offline — the OS, not a
  // request outcome, owns connectivity.
  ["leaves an authoritative source in charge", true, true],
  // A custom/headless source without the authoritative flag leaves the SDK
  // non-authoritative, so a failed fetch still acts as a connectivity hint.
  ["takes the SDK offline when the source is not authoritative", false, false],
])("a failed request %s", (_, authoritative, online) => {
  const { tearleads } = mountWithSource(
    authoritative ? { ...ONLINE, authoritative } : ONLINE,
  );

  expect(tearleads.network.online).toBe(true);
  act(() => tearleads.network.reportReachability(false));
  expect(tearleads.network.online).toBe(online);
});

test("browser connectivity keeps backend recovery retries live", () => {
  const { tearleads } = mountWithSource(createBrowserNetworkStatusSource());

  expect(tearleads.network.online).toBe(true);
  act(() => tearleads.network.reportReachability(false));
  expect(tearleads.network.online).toBe(true);

  dispatch("offline");
  expect(tearleads.network.online).toBe(false);
  act(() => tearleads.network.reportReachability(true));
  expect(tearleads.network.online).toBe(true);

  dispatch("offline", "online");
  expect(tearleads.network.online).toBe(true);
});

test("logs the network source diagnostic snapshot when the source provides one", async () => {
  const { logged } = mountWithSource({
    ...ONLINE,
    diagnose: () =>
      Promise.resolve("platform=android nativePlugin=false connected=false"),
  });

  await waitFor(() =>
    expect(logged()).toContainEqual(
      expect.stringContaining(
        "Network source: platform=android nativePlugin=false",
      ),
    ),
  );
});

test("logs no diagnostic when the source omits diagnose (browser default)", async () => {
  const { logged } = mountWithSource(ONLINE);

  // Flush the microtask window a diagnose() would have logged in; the optional
  // chaining must short-circuit (no throw) and add no "Network source:" entry.
  await act(() => Promise.resolve());
  expect(logged()).not.toContainEqual(
    expect.stringContaining("Network source:"),
  );
});
