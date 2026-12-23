import { afterEach, expect, test } from "bun:test";
import {
  blobThumbnailNamespace,
  createDomainScope,
} from "@tearleads/client-sdk";
import { act, renderHook } from "@testing-library/react";
import { installIdentityDataTestStorage } from "../../../test/helpers/identityDataTestStorage";
import { useOptionalPurchases } from "../../providers/purchases/PurchasesProvider";
import { getFavoritesStorageKey } from "../../stores/favorites/localFavoritesStorage";
import {
  loadSecurityIncidentAcknowledgement,
  saveSecurityIncidentAcknowledgement,
} from "../../stores/security-incidents/securityIncidentAcknowledgement";
import {
  resolveLogoutOptions,
  runConfirmedLogout,
  useLogoutConfirmationDialogState,
} from "./useLogoutConfirmation";

afterEach(() => {
  globalThis.localStorage.clear();
});

const DISMISSED_INCIDENT = {
  detectedAt: "2026-12-01T10:00:00.000Z",
  id: "rollback",
  occurrenceCount: 1,
};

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

for (const [name, input, said] of [
  ["deletes the local data", {}, [true, "deleted"]],
  ["cannot delete it", { fails: true }, [true, "deleted", false]],
  ["keeps it", { keepLocalData: true }, []],
  ["is overtaken", { fails: true, overtaken: true }, [true, "deleted"]],
] as const) {
  test(`a log out that ${name} says what became of the device keys`, async () => {
    const { fails, keepLocalData, overtaken } = {
      fails: false,
      keepLocalData: false,
      overtaken: false,
      ...input,
    };
    const events: Array<boolean | string> = [];
    let current = true;
    await runConfirmedLogout({
      getSigningFingerprint: () => "identity-a",
      keepLocalData,
      log: () => undefined,
      logError: () => undefined,
      onDeviceKeysDeleted: (deleted) => events.push(deleted),
      purgeWorker: async () => {
        events.push("deleted");
        current = !overtaken;
        if (fails) throw new Error("The database is in use.");
      },
      session: {
        logoutRemote: async (onLocalLogout) => {
          // The page never sees the ended session without it.
          const cleanup = onLocalLogout?.(() => current);
          expect(events).toEqual(said.slice(0, 2));
          await cleanup;
          return true;
        },
      },
      signingFingerprint: "identity-a",
    });
    expect(events).toEqual([...said]);
  });
}

test("useOptionalPurchases returns null outside PurchasesProvider", () => {
  const { result, unmount } = renderHook(() => useOptionalPurchases());
  try {
    expect(result.current).toBeNull();
  } finally {
    unmount();
  }
});

test("runConfirmedLogout clears local favorites and incident dismissals only when keepLocalData is false for the active identity", async () => {
  const savedFavorites = JSON.stringify([
    { id: "work-folder", kind: "container" },
  ]);
  for (const scopeId of ["identity-a", "identity-b"]) {
    saveSecurityIncidentAcknowledgement(scopeId, [DISMISSED_INCIDENT]);
  }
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
  expect(loadSecurityIncidentAcknowledgement("identity-a").size).toBe(1);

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
  expect(loadSecurityIncidentAcknowledgement("identity-a").size).toBe(0);
  expect(loadSecurityIncidentAcknowledgement("identity-b").size).toBe(1);
});

test("wiping local data removes the identity's attachments and thumbnails", async () => {
  const fingerprints = ["a".repeat(64), "b".repeat(64)];
  const [loggedOut, other] = fingerprints as [string, string];
  const opfs = installIdentityDataTestStorage(fingerprints);
  try {
    await runConfirmedLogout({
      getSigningFingerprint: () => loggedOut,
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
      signingFingerprint: loggedOut,
    });
    expect(opfs.blobs).toEqual(new Set([other, blobThumbnailNamespace(other)]));
    expect(opfs.removals).toEqual([
      `blobs/${loggedOut}`,
      `blobs/${blobThumbnailNamespace(loggedOut)}`,
    ]);
  } finally {
    opfs.restore();
  }
});

test("an install that always wipes keeps no local data, whatever the log out asked for", () => {
  // A paired or recovered device: a caller that asks to keep data is overruled.
  expect(resolveLogoutOptions({ keepLocalData: true }, true)).toEqual({
    keepLocalData: false,
  });
  expect(resolveLogoutOptions({ keepLocalData: false }, true)).toEqual({
    keepLocalData: false,
  });
  // A device that holds the root key keeps what its dialog chose.
  expect(resolveLogoutOptions({ keepLocalData: true }, false)).toEqual({
    keepLocalData: true,
  });
  expect(resolveLogoutOptions({ keepLocalData: false }, false)).toEqual({
    keepLocalData: false,
  });
});
