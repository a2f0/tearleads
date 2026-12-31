import { afterEach, expect, test } from "bun:test";
import {
  createEngineRuntimeShell,
  createMemoryBlobStore,
} from "@tearleads/client-sdk";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
} from "@tearleads/crypto";
import { act, cleanup, render } from "@testing-library/react";
import { testEngineIdentityKeys } from "../../../test/helpers/engine/testEngineIdentityKeys";
import { createSharedMemoryLocalKeyringFactory } from "../../../test/helpers/identity/sharedMemoryLocalKeyring";
import { getFavoritesStorageKey } from "../../stores/favorites/localFavoritesStorage";
import { LocalIdentityRepository } from "../identity/localIdentityRegistry";
import { useDestroyKey } from "../identity/useDestroyKey";
import { localIdentityScope } from "../local-keyring/localKeyringScopes";
import { DatabaseProvider, useDatabase } from "./DatabaseProvider";

afterEach(() => {
  cleanup();
  localStorage.clear();
});

test("DatabaseProvider outside EngineProvider exposes status='disabled' and fails closed on purge operations", async () => {
  const captured: { db: ReturnType<typeof useDatabase> | null } = { db: null };
  function Probe() {
    captured.db = useDatabase();
    return null;
  }

  const view = render(
    <DatabaseProvider>
      <Probe />
    </DatabaseProvider>,
  );

  expect(captured.db?.status).toBe("disabled");
  expect(captured.db?.client).toBeNull();
  await expect(
    captured.db?.purgeIdentityDatabase("fp-rust-engine"),
  ).rejects.toThrow("outside EngineProvider");
  await expect(captured.db?.purgeWorker()).rejects.toThrow(
    "outside EngineProvider",
  );

  view.unmount();
});

test("destroyKey fails closed against disabled DatabaseProvider without deleting saved keys or favorites", async () => {
  const tearleads = createEngineRuntimeShell({
    blobStore: createMemoryBlobStore(),
    logger: { log: () => {}, logError: () => {} },
  });
  const repository = new LocalIdentityRepository({
    identityKeys: testEngineIdentityKeys,
    keyring: createSharedMemoryLocalKeyringFactory()(),
    scope: localIdentityScope("disabled-db-destroy-test"),
    storage: localStorage,
    storageKey: "disabled-db-destroy-registry",
  });
  await tearleads.identity.setKeyPairs({
    encapsulationKeyPair: generateKemSeedAndKeyPair(),
    signingKeyPair: generateSigningSeedAndKeyPair(),
  });
  const identity = await tearleads.identity.exportKeyPackage();
  await repository.upsert(identity);
  const favoritesKey = getFavoritesStorageKey(identity.signingFingerprint);
  const savedFavorites = JSON.stringify([{ id: "c-1", kind: "container" }]);
  localStorage.setItem(favoritesKey, savedFavorites);

  let removedCallbackCalled = false;
  const captured: {
    destroyKey: ((fp: string) => Promise<boolean>) | null;
  } = { destroyKey: null };

  function DestroyProbe() {
    const { purgeIdentityDatabase } = useDatabase();
    const { destroyKey } = useDestroyKey({
      generationIdRef: { current: 0 },
      generationInFlight: { current: false },
      localPersistence: repository,
      onIdentitiesChanged: () => {},
      onIdentityRemoved: () => {
        removedCallbackCalled = true;
      },
      purgeIdentityDatabase,
      setTransitionInFlight: () => {},
      tearleads,
      transitionInFlightRef: { current: false },
    });
    captured.destroyKey = destroyKey;
    return null;
  }

  const view = render(
    <DatabaseProvider>
      <DestroyProbe />
    </DatabaseProvider>,
  );

  try {
    let caught: unknown = null;
    await act(async () => {
      try {
        await captured.destroyKey?.(identity.signingFingerprint);
      } catch (error) {
        caught = error;
      }
    });
    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toContain("outside EngineProvider");
    expect(removedCallbackCalled).toBe(false);
    expect(localStorage.getItem(favoritesKey)).toBe(savedFavorites);
    const remaining = await repository.load();
    expect(
      remaining.identities.map((entry) => entry.signingFingerprint),
    ).toEqual([identity.signingFingerprint]);
  } finally {
    view.unmount();
    tearleads.dispose();
  }
});
