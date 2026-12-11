import { afterEach, expect, test } from "bun:test";
import { act, cleanup, waitFor } from "@testing-library/react";
import { renderDatabaseProvider } from "../../../test/helpers/databaseProviderTestHarness";
import { createRestartSensitiveSQLiteRuntimeFactory } from "../../../test/helpers/databaseRuntimeFactories";

const TEST_SIGNING_FINGERPRINT =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

function dispatchPersistedPageShow(): void {
  const event = new Event("pageshow");
  Object.defineProperty(event, "persisted", { value: true });
  window.dispatchEvent(event);
}

afterEach(() => {
  cleanup();
});

test("native storage hosts with releaseDatabaseOnPageHide=false skip pagehide termination while reloading on bfcache restore", async () => {
  const runtimeFactory = createRestartSensitiveSQLiteRuntimeFactory();
  let reloadCount = 0;
  const originalReload = window.location.reload;
  Object.defineProperty(window.location, "reload", {
    configurable: true,
    value: () => {
      reloadCount += 1;
    },
    writable: true,
  });

  const view = renderDatabaseProvider({
    createSQLiteRuntime: runtimeFactory.createSQLiteRuntime,
    releaseDatabaseOnPageHide: false,
  });

  try {
    await view.controlsReady.promise;
    await act(async () => {
      await view.getControls().ensureIdentityReady(TEST_SIGNING_FINGERPRINT);
    });
    await waitFor(() => {
      expect(view.getControls().status).toBe("ready");
    });

    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });

    expect(runtimeFactory.getStats()).toEqual({
      closeCount: 0,
      createCount: 1,
      initCount: 1,
      terminateCount: 0,
    });
    expect(reloadCount).toBe(0);
    expect(view.getControls().status).toBe("ready");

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
    await act(async () => {
      view.unmount();
      runtimeFactory.releaseClose();
      await Promise.resolve();
    });
  }
});

test("browser OPFS hosts keep default pagehide termination and bfcache reload active", async () => {
  const runtimeFactory = createRestartSensitiveSQLiteRuntimeFactory();
  let reloadCount = 0;
  const originalReload = window.location.reload;
  Object.defineProperty(window.location, "reload", {
    configurable: true,
    value: () => {
      reloadCount += 1;
    },
    writable: true,
  });

  const view = renderDatabaseProvider({
    createSQLiteRuntime: runtimeFactory.createSQLiteRuntime,
  });

  try {
    await view.controlsReady.promise;
    await act(async () => {
      await view.getControls().ensureIdentityReady(TEST_SIGNING_FINGERPRINT);
    });
    await waitFor(() => {
      expect(view.getControls().status).toBe("ready");
    });

    act(() => {
      window.dispatchEvent(new Event("pagehide"));
      dispatchPersistedPageShow();
    });

    expect(runtimeFactory.getStats()).toEqual({
      closeCount: 0,
      createCount: 1,
      initCount: 1,
      terminateCount: 1,
    });
    expect(reloadCount).toBe(1);
  } finally {
    Object.defineProperty(window.location, "reload", {
      configurable: true,
      value: originalReload,
      writable: true,
    });
    await act(async () => {
      view.unmount();
      runtimeFactory.releaseClose();
      await Promise.resolve();
    });
  }
});
