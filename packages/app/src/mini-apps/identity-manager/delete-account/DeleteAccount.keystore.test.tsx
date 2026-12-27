import { afterEach, expect, test } from "bun:test";
import {
  createIdentityKeyPackage,
  createLocalKeyring,
  createMemoryLocalKeyringManifestStore,
  createMemoryWrappingKeyKeystore,
} from "@tearleads/client-sdk";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { createDeferred } from "../../../../test/helpers/deferred";
import {
  authenticateDeleteAccountSession,
  BASE_ACCOUNT_DELETION_STATUS,
  BASE_DELETE_ACCOUNT_RESULT,
  createLiveKeystoreProxy,
  openAndSubmitAccountDeletion,
  renderToggleableDeleteAccountRuntime,
} from "../../../../test/helpers/deleteAccountTestHarness";
import { createFakeIndexedDb } from "../../../../test/helpers/fakeIndexedDb";
import { cleanupIdentityManagerTestEnvironment } from "../../../../test/helpers/identityManagerTestRuntime";
import "../../../../test/helpers/msw/server";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import { testEngineIdentityKeys } from "../../../../test/helpers/testEngineIdentityKeys";
import { LocalIdentityRepository } from "../../../providers/identity/localIdentityRegistry";
import { localIdentityScope } from "../../../providers/local-keyring/localKeyringScopes";
import { getOrCreateDeleteAccountStore } from "./deleteAccountRuntime";

afterEach(async () => {
  await cleanupIdentityManagerTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test("Locking the keyring mid-delete while Identity Manager unmounts preserves other identities and skips clearNativeCache on retry", async () => {
  const originalIndexedDB = globalThis.indexedDB;
  const hadIndexedDB = "indexedDB" in globalThis;
  Reflect.set(globalThis, "indexedDB", createFakeIndexedDb());
  let clearNativeCacheCalls = 0;
  const deleteGate = createDeferred<typeof BASE_DELETE_ACCOUNT_RESULT>();
  const { identityRef, lockRef, restore, tearleads, view } =
    await renderToggleableDeleteAccountRuntime({
      browserManagedKeyring: true,
      clearNativeCache: async () => {
        clearNativeCacheCalls += 1;
      },
      localIdentityNamespace: "delete-account-mid-lock-test",
      workflows: {
        deleteAccount: async (sdk) => {
          const result = await deleteGate.promise;
          sdk.session.setContext({ authToken: null, isAuthenticated: false });
          return result;
        },
        getAccountDeletionStatus: async () => BASE_ACCOUNT_DELETION_STATUS,
      },
    });
  try {
    await act(async () => {
      expect(await identityRef.current?.generateKey()).toBe(true);
    });
    const fingerprintB = tearleads.identity.signingFingerprint;
    if (!fingerprintB) throw new Error("Expected fingerprintB.");
    await act(async () => {
      expect(await identityRef.current?.createIdentity()).toBe(true);
    });
    expect(tearleads.identity.signingFingerprint).not.toBe(fingerprintB);
    await waitFor(() =>
      expect(identityRef.current?.localIdentities).toHaveLength(2),
    );
    await act(async () => {
      expect(await lockRef.current?.setPinCode("824913")).toBe(true);
    });
    authenticateDeleteAccountSession(tearleads);
    fireEvent.click(view.getByRole("button", { name: "Delete Account" }));
    await openAndSubmitAccountDeletion(view);

    // Lock pane and unmount Identity Manager while DELETE /auth/account is in flight.
    act(() => {
      expect(lockRef.current?.lock()).toBe(true);
    });
    fireEvent.click(view.getByRole("button", { name: "Toggle Manager" }));
    await waitFor(() => expect(lockRef.current?.isLocked).toBe(true));

    deleteGate.resolve(BASE_DELETE_ACCOUNT_RESULT);
    await waitFor(() =>
      expect(getOrCreateDeleteAccountStore(tearleads).snapshot.status).toBe(
        "local-cleanup-failed",
      ),
    );
    expect(clearNativeCacheCalls).toBe(0);

    await act(async () => {
      expect(await lockRef.current?.unlock("824913")).toBe(true);
    });
    await waitFor(() => {
      expect(identityRef.current?.localIdentityRestoreSettled).toBe(true);
      expect(identityRef.current?.localIdentities).toHaveLength(2);
    });
    fireEvent.click(view.getByRole("button", { name: "Toggle Manager" }));
    fireEvent.click(view.getByRole("button", { name: "Delete Account" }));
    expect(
      await view.findByText("Account deleted — finish local cleanup"),
    ).toBeTruthy();

    fireEvent.click(view.getByRole("button", { name: "Retry local cleanup" }));
    await waitFor(() =>
      expect(view.getByText("Account permanently deleted")).toBeTruthy(),
    );
    expect(clearNativeCacheCalls).toBe(0);
    expect(view.queryByRole("button", { name: "Start fresh" })).toBeNull();
    expect(
      identityRef.current?.localIdentities.map((i) => i.signingFingerprint),
    ).toEqual([fingerprintB]);
  } finally {
    deleteGate.resolve(BASE_DELETE_ACCOUNT_RESULT);
    restore();
    if (hadIndexedDB) Reflect.set(globalThis, "indexedDB", originalIndexedDB);
    else Reflect.deleteProperty(globalThis, "indexedDB");
  }
});

test("Deleting last identity with native keystore wipe clears keyring manifests and clears receipt when a new identity is created", async () => {
  const manifestStore = createMemoryLocalKeyringManifestStore();
  let keystore = createMemoryWrappingKeyKeystore();
  const keystoreProxy = createLiveKeystoreProxy(() => keystore);
  let wipeCalls = 0;

  const { identityRef, lockRef, restore, tearleads, view } =
    await renderToggleableDeleteAccountRuntime({
      clearNativeCache: async () => {
        wipeCalls += 1;
        // Mirrors Electrobun wipeStorage(): wipes OS wrapping keys while
        // leaving WebView manifest storage untouched.
        keystore = createMemoryWrappingKeyKeystore();
      },
      hostOverrides: {
        createLocalKeyring: undefined,
        createLocalKeyringManifestStore: () => manifestStore,
        createWrappingKeyKeystore: () => keystoreProxy,
      },
      localIdentityNamespace: "delete-account-native-keystore-test",
      workflows: {
        deleteAccount: async (sdk) => {
          sdk.session.setContext({ authToken: null, isAuthenticated: false });
          return BASE_DELETE_ACCOUNT_RESULT;
        },
        getAccountDeletionStatus: async () => BASE_ACCOUNT_DELETION_STATUS,
      },
    });
  try {
    await act(async () => {
      expect(await identityRef.current?.generateKey()).toBe(true);
    });
    const sqliteScope = { namespace: "tearleads.sqlite" };
    const preSession = await lockRef.current
      ?.createLocalKeyring?.()
      .getOrCreateSession(sqliteScope);
    preSession?.dispose();
    expect(await manifestStore.loadManifest(sqliteScope)).not.toBeNull();
    authenticateDeleteAccountSession(tearleads);

    fireEvent.click(view.getByRole("button", { name: "Delete Account" }));
    await openAndSubmitAccountDeletion(view);
    await waitFor(() =>
      expect(view.getByText("Account permanently deleted")).toBeTruthy(),
    );
    expect(wipeCalls).toBe(1);
    expect(await manifestStore.loadManifest(sqliteScope)).toBeNull();

    const postSession = await lockRef.current
      ?.createLocalKeyring?.()
      .getOrCreateSession(sqliteScope);
    expect(postSession).toBeTruthy();
    postSession?.dispose();

    // Generating a new signed-out identity immediately clears the stale receipt
    // so "Start fresh" cannot wipe the newly created identity.
    await act(async () => {
      expect(await identityRef.current?.generateKey()).toBe(true);
    });
    expect(tearleads.identity.signingFingerprint).toBeTruthy();
    await waitFor(() => {
      expect(view.queryByText("Account permanently deleted")).toBeNull();
      expect(view.queryByRole("button", { name: "Start fresh" })).toBeNull();
    });
  } finally {
    restore();
  }
});

test("Deleting last identity in one namespace preserves shared keyring scopes and skips clearNativeCache when another namespace has saved identities", async () => {
  const manifestStore = createMemoryLocalKeyringManifestStore();
  let keystore = createMemoryWrappingKeyKeystore();
  const keystoreProxy = createLiveKeystoreProxy(() => keystore);
  let wipeCalls = 0;

  // Persist an identity in a sibling namespace on the same origin (e.g. dual-pane demo).
  const siblingNamespace = "delete-account-sibling-right";
  const siblingKeyring = createLocalKeyring({
    keystore: keystoreProxy,
    manifestStore,
  });
  const siblingRepo = new LocalIdentityRepository({
    identityKeys: testEngineIdentityKeys,
    keyring: siblingKeyring,
    scope: localIdentityScope(siblingNamespace),
    storage: localStorage,
    storageKey: `tearleads.local-identity-registry:${siblingNamespace}`,
  });
  const siblingPkg = await createIdentityKeyPackage(
    await testEngineIdentityKeys.create(),
  );
  await siblingRepo.upsert(siblingPkg);
  const sqliteScope = { namespace: "tearleads.sqlite" };
  const blobScope = { namespace: "tearleads.blob-store" };
  const preSqlite = await siblingKeyring.getOrCreateSession(sqliteScope);
  const preBlob = await siblingKeyring.getOrCreateSession(blobScope);
  preSqlite.dispose();
  preBlob.dispose();

  const { identityRef, restore, tearleads, view } =
    await renderToggleableDeleteAccountRuntime({
      clearNativeCache: async () => {
        wipeCalls += 1;
        keystore = createMemoryWrappingKeyKeystore();
      },
      hostOverrides: {
        createLocalKeyring: undefined,
        createLocalKeyringManifestStore: () => manifestStore,
        createWrappingKeyKeystore: () => keystoreProxy,
      },
      localIdentityNamespace: "delete-account-sibling-left",
      workflows: {
        deleteAccount: async (sdk) => {
          sdk.session.setContext({ authToken: null, isAuthenticated: false });
          return BASE_DELETE_ACCOUNT_RESULT;
        },
        getAccountDeletionStatus: async () => BASE_ACCOUNT_DELETION_STATUS,
      },
    });
  try {
    await act(async () => {
      expect(await identityRef.current?.generateKey()).toBe(true);
    });
    authenticateDeleteAccountSession(tearleads);

    fireEvent.click(view.getByRole("button", { name: "Delete Account" }));
    await openAndSubmitAccountDeletion(view);
    await waitFor(() =>
      expect(view.getByText("Account permanently deleted")).toBeTruthy(),
    );

    expect(wipeCalls).toBe(0);
    expect(view.queryByRole("button", { name: "Start fresh" })).toBeNull();
    expect(await manifestStore.loadManifest(sqliteScope)).not.toBeNull();
    expect(await manifestStore.loadManifest(blobScope)).not.toBeNull();
    expect((await siblingRepo.load()).activeSigningFingerprint).toBe(
      siblingPkg.signingFingerprint,
    );
    const postSqlite = await siblingKeyring.loadSession(sqliteScope);
    expect(postSqlite).not.toBeNull();
    postSqlite?.dispose();
  } finally {
    siblingKeyring.close?.();
    restore();
  }
});
