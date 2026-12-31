import { afterEach, expect, test } from "bun:test";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { createFakeEngineClient } from "../../../test/helpers/engine/fakeEngineClient";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import {
  type EngineHostContextValue,
  EngineProvider,
  useOptionalEngineHost,
} from "../engine/EngineProvider";
import { AppHostConfigProvider } from "../host/AppHostConfigProvider";
import { useDatabase } from "./DatabaseProvider";

function dispatchPersistedPageShow(): void {
  const event = new Event("pageshow");
  Object.defineProperty(event, "persisted", { value: true });
  window.dispatchEvent(event);
}

function renderEnginePageHideHarness(options?: {
  readonly releaseDatabaseOnPageHide?: boolean;
}) {
  const fake = createFakeEngineClient();
  const captured: {
    db: ReturnType<typeof useDatabase> | null;
    host: EngineHostContextValue | null;
  } = { db: null, host: null };

  function Probe() {
    captured.db = useDatabase();
    captured.host = useOptionalEngineHost();
    return null;
  }

  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    createEngineClient: async () => fake.client,
    releaseDatabaseOnPageHide: options?.releaseDatabaseOnPageHide,
    storagePersistence: {
      databasePersistence: "memory",
      requestPersistentStorage: false,
    },
    wsUrl: "ws://localhost:3001/events",
  });

  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <EngineProvider>
        <Probe />
      </EngineProvider>
    </AppHostConfigProvider>,
  );

  return { captured, fake, view };
}

afterEach(() => {
  cleanup();
});

test("native storage hosts with releaseDatabaseOnPageHide=false skip pagehide termination while reloading on bfcache restore", async () => {
  let reloadCount = 0;
  const originalReload = window.location.reload;
  Object.defineProperty(window.location, "reload", {
    configurable: true,
    value: () => {
      reloadCount += 1;
    },
    writable: true,
  });

  const { captured, fake, view } = renderEnginePageHideHarness({
    releaseDatabaseOnPageHide: false,
  });

  try {
    await act(async () => {
      await captured.host?.open({
        dbName: "/app-identity-test.db",
        key: "test",
        persistence: "memory",
        scopeKey: "test",
      });
    });
    await waitFor(() => {
      expect(captured.db?.status).toBe("ready");
    });

    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });

    expect(fake.terminated()).toBe(false);
    expect(fake.closed()).toBe(false);
    expect(reloadCount).toBe(0);
    expect(captured.db?.status).toBe("ready");

    act(() => {
      dispatchPersistedPageShow();
    });
    expect(reloadCount).toBe(1);
  } finally {
    Object.defineProperty(window.location, "reload", {
      configurable: true,
      value: originalReload,
      writable: true,
    });
    view.unmount();
  }
});

test("browser OPFS hosts keep default pagehide termination and bfcache reload active", async () => {
  let reloadCount = 0;
  const originalReload = window.location.reload;
  Object.defineProperty(window.location, "reload", {
    configurable: true,
    value: () => {
      reloadCount += 1;
    },
    writable: true,
  });

  const { captured, fake, view } = renderEnginePageHideHarness();

  try {
    await act(async () => {
      await captured.host?.open({
        dbName: "/app-identity-test.db",
        key: "test",
        persistence: "memory",
        scopeKey: "test",
      });
    });
    await waitFor(() => {
      expect(captured.db?.status).toBe("ready");
    });

    act(() => {
      window.dispatchEvent(new Event("pagehide"));
      dispatchPersistedPageShow();
    });

    expect(fake.terminated()).toBe(true);
    expect(reloadCount).toBe(1);
  } finally {
    Object.defineProperty(window.location, "reload", {
      configurable: true,
      value: originalReload,
      writable: true,
    });
    view.unmount();
  }
});
