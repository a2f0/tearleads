import { afterEach, expect, test } from "bun:test";
import { createDomainScope } from "@tearleads/client-sdk";
import { act, renderHook } from "@testing-library/react";
import { useOptionalPurchases } from "../../providers/purchases/PurchasesProvider";
import { getFavoritesStorageKey } from "../../stores/favorites/localFavoritesStorage";
import {
  runConfirmedLogout,
  useLogoutConfirmationDialogState,
} from "./useLogoutConfirmation";

afterEach(() => {
  globalThis.localStorage.clear();
});

test("a delayed logout cannot clear or wipe a newly selected identity", async () => {
  let currentSigningFingerprint: string | null = "identity-a";
  let purgeCount = 0;
  let clearedSessionListCount = 0;

  const result = await runConfirmedLogout({
    getSigningFingerprint: () => currentSigningFingerprint,
    keepLocalData: false,
    log: () => undefined,
    logError: () => undefined,
    onAfterLocalLogout: () => {
      clearedSessionListCount += 1;
    },
    purgeWorker: async () => {
      purgeCount += 1;
    },
    session: {
      logoutRemote: async (onLocalLogout) => {
        currentSigningFingerprint = "identity-b";
        await onLocalLogout?.(() => true);
        return true;
      },
    },
    signingFingerprint: "identity-a",
  });

  expect(result).toBe(true);
  expect(clearedSessionListCount).toBe(0);
  expect(purgeCount).toBe(0);
});

test("a completed logout closes only the dialog that submitted it", () => {
  let scope = createDomainScope();
  const { result, rerender, unmount } = renderHook(() =>
    useLogoutConfirmationDialogState(scope),
  );
  try {
    act(result.current.requestLogout);
    const closeFirst = result.current.closeLogoutDialog;
    scope = createDomainScope();
    rerender();
    act(result.current.requestLogout);
    act(closeFirst);
    expect(result.current.isOpen).toBe(true);
  } finally {
    unmount();
  }
});

test("runConfirmedLogout resets purchases after local wipe without blocking logout", async () => {
  const events: string[] = [];
  const loggedErrors: string[] = [];
  const resetDeferred = Promise.withResolvers<void>();

  const result = await runConfirmedLogout({
    getSigningFingerprint: () => "identity-a",
    keepLocalData: false,
    log: () => undefined,
    logError: (message) => {
      loggedErrors.push(message);
    },
    purgeWorker: async () => {
      events.push("purge");
    },
    resetPurchases: async () => {
      events.push("reset-start");
      await resetDeferred.promise;
    },
    session: {
      logoutRemote: async (onLocalLogout) => {
        await onLocalLogout?.(() => true);
        return true;
      },
    },
    signingFingerprint: "identity-a",
  });

  // Logout and local wipe finished without waiting on the hung provider reset.
  expect(result).toBe(true);
  expect(events).toEqual(["purge", "reset-start"]);

  resetDeferred.reject(new Error("provider unavailable"));
  await Promise.resolve();
  await Promise.resolve();
  expect(loggedErrors).toEqual([
    "Failed to reset purchases identity on logout",
  ]);
});

test("useOptionalPurchases returns null outside PurchasesProvider", () => {
  const { result, unmount } = renderHook(() => useOptionalPurchases());
  try {
    expect(result.current).toBeNull();
  } finally {
    unmount();
  }
});

test("runConfirmedLogout clears local favorites only when keepLocalData is false for the active identity", async () => {
  const savedFavorites = JSON.stringify([
    { id: "work-folder", kind: "container" },
  ]);
  globalThis.localStorage.setItem(
    getFavoritesStorageKey("identity-a"),
    savedFavorites,
  );
  globalThis.localStorage.setItem(
    getFavoritesStorageKey("identity-b"),
    savedFavorites,
  );

  // Keeping local data preserves favorites.
  await runConfirmedLogout({
    getSigningFingerprint: () => "identity-a",
    keepLocalData: true,
    log: () => undefined,
    logError: () => undefined,
    purgeWorker: async () => undefined,
    session: {
      logoutRemote: async (onLocalLogout) => {
        await onLocalLogout?.(() => true);
        return true;
      },
    },
    signingFingerprint: "identity-a",
  });
  expect(
    globalThis.localStorage.getItem(getFavoritesStorageKey("identity-a")),
  ).toBe(savedFavorites);

  // Wiping local data clears only the logged-out identity's favorites.
  await runConfirmedLogout({
    getSigningFingerprint: () => "identity-a",
    keepLocalData: false,
    log: () => undefined,
    logError: () => undefined,
    purgeWorker: async () => undefined,
    session: {
      logoutRemote: async (onLocalLogout) => {
        await onLocalLogout?.(() => true);
        return true;
      },
    },
    signingFingerprint: "identity-a",
  });
  expect(
    globalThis.localStorage.getItem(getFavoritesStorageKey("identity-a")),
  ).toBeNull();
  expect(
    globalThis.localStorage.getItem(getFavoritesStorageKey("identity-b")),
  ).toBe(savedFavorites);
});
