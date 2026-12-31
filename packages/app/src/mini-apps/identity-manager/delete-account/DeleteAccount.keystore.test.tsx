import { afterEach, expect, spyOn, test } from "bun:test";
import {
  createIdentityKeyPackage,
  createLocalKeyring,
  createMemoryLocalKeyringManifestStore,
  createMemoryWrappingKeyKeystore,
} from "@tearleads/client-sdk";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { createDeferred } from "../../../../test/helpers/deferred";
import { createFakeIndexedDb } from "../../../../test/helpers/fakeIndexedDb";
import {
  authenticateDeleteAccountSession,
  BASE_ACCOUNT_DELETION_STATUS,
  BASE_DELETE_ACCOUNT_RESULT,
  createLiveKeystoreProxy,
  openAndSubmitAccountDeletion,
  renderToggleableDeleteAccountRuntime,
} from "../../../../test/helpers/identity/deleteAccountTestHarness";
import {
  cleanupIdentityManagerTestEnvironment,
  createIdentityManagerHostConfig,
  IdentityManagerTestRuntime,
  TestWebSocket,
} from "../../../../test/helpers/identity/identityManagerTestRuntime";
import "../../../../test/helpers/msw/server";
import { testEngineIdentityKeys } from "../../../../test/helpers/engine/testEngineIdentityKeys";
import { MOCK_SERVER_RESET_TIMEOUT_MS } from "../../../../test/helpers/msw/server";
import { PANE_LONG_ASYNC_TEST_TIMEOUT_MS } from "../../../../test/helpers/pane/paneTestUtils";
import * as deviceReset from "../../../providers/device-reset/deviceReset";
import { useIdentity } from "../../../providers/identity/IdentityProvider";
import { LocalIdentityRepository } from "../../../providers/identity/localIdentityRegistry";
import { useLocalKeyringLock } from "../../../providers/local-keyring/LocalKeyringLockProvider";
import { localIdentityScope } from "../../../providers/local-keyring/localKeyringScopes";
import { IdentityManagerPinCodeSection } from "../panels/IdentityManagerPinCodeSection";
import { getOrCreateDeleteAccountStore } from "./deleteAccountRuntime";

// Native reopenable SQLite vaults run key derivation and schema migration on
// disk; allow headroom above Testing Library's 1 s default under CI load.
const KEYSTORE_WAIT_OPTIONS = { timeout: 10_000 } as const;
const KEYSTORE_TEST_TIMEOUT_MS = PANE_LONG_ASYNC_TEST_TIMEOUT_MS;

afterEach(async () => {
  await cleanupIdentityManagerTestEnvironment();
}, MOCK_SERVER_RESET_TIMEOUT_MS);

test(
  "Locking the keyring mid-delete while Identity Manager unmounts preserves other identities and skips clearNativeCache on retry",
  async () => {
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
        waitOptions: KEYSTORE_WAIT_OPTIONS,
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
      await waitFor(
        () => expect(identityRef.current?.localIdentities).toHaveLength(2),
        KEYSTORE_WAIT_OPTIONS,
      );
      await act(async () => {
        expect(await lockRef.current?.setPinCode("824913")).toBe(true);
      });
      authenticateDeleteAccountSession(tearleads);
      fireEvent.click(view.getByRole("button", { name: "Delete Account" }));
      await openAndSubmitAccountDeletion(view, KEYSTORE_WAIT_OPTIONS);

      // Lock pane and unmount Identity Manager while DELETE /auth/account is in flight.
      act(() => {
        expect(lockRef.current?.lock()).toBe(true);
      });
      fireEvent.click(view.getByRole("button", { name: "Toggle Manager" }));
      await waitFor(
        () => expect(lockRef.current?.isLocked).toBe(true),
        KEYSTORE_WAIT_OPTIONS,
      );

      deleteGate.resolve(BASE_DELETE_ACCOUNT_RESULT);
      await waitFor(
        () =>
          expect(getOrCreateDeleteAccountStore(tearleads).snapshot.status).toBe(
            "local-cleanup-failed",
          ),
        KEYSTORE_WAIT_OPTIONS,
      );
      expect(clearNativeCacheCalls).toBe(0);

      await act(async () => {
        expect(await lockRef.current?.unlock("824913")).toBe(true);
      });
      await waitFor(() => {
        expect(identityRef.current?.localIdentityRestoreSettled).toBe(true);
        expect(identityRef.current?.localIdentities).toHaveLength(2);
      }, KEYSTORE_WAIT_OPTIONS);
      fireEvent.click(view.getByRole("button", { name: "Toggle Manager" }));
      fireEvent.click(view.getByRole("button", { name: "Delete Account" }));
      expect(
        await view.findByText(
          "Account deleted — finish local cleanup",
          undefined,
          KEYSTORE_WAIT_OPTIONS,
        ),
      ).toBeTruthy();

      fireEvent.click(
        view.getByRole("button", { name: "Retry local cleanup" }),
      );
      await waitFor(
        () =>
          expect(view.getByText("Account permanently deleted")).toBeTruthy(),
        KEYSTORE_WAIT_OPTIONS,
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
  },
  KEYSTORE_TEST_TIMEOUT_MS,
);

const SQLITE_SCOPE = { namespace: "tearleads.sqlite" };
const BLOB_SCOPE = { namespace: "tearleads.blob-store" };

async function startNativeKeystoreDeletion(options: {
  readonly failSqliteDeleteOnce?: boolean;
  readonly localIdentityNamespace: string;
  readonly beforeRender?: (ctx: {
    readonly keystore: ReturnType<typeof createLiveKeystoreProxy>;
    readonly manifestStore: ReturnType<
      typeof createMemoryLocalKeyringManifestStore
    >;
  }) => Promise<void>;
}) {
  const manifestStore = createMemoryLocalKeyringManifestStore();
  let backingKeystore = createMemoryWrappingKeyKeystore();
  const baseProxy = createLiveKeystoreProxy(() => backingKeystore);
  let failOnce = Boolean(options.failSqliteDeleteOnce);
  const keystore = {
    ...baseProxy,
    deleteWrappingKey: async (scope: { readonly namespace: string }) => {
      if (failOnce && scope.namespace === SQLITE_SCOPE.namespace) {
        failOnce = false;
        throw new Error("OS keychain temporarily busy");
      }
      return baseProxy.deleteWrappingKey(scope);
    },
    get provider() {
      return baseProxy.provider;
    },
  };
  let wipeCalls = 0;
  await options.beforeRender?.({ keystore, manifestStore });

  const runtime = await renderToggleableDeleteAccountRuntime({
    clearNativeCache: async () => {
      wipeCalls += 1;
      // Mirrors Electrobun wipeStorage(): wipes OS wrapping keys while
      // leaving WebView manifest storage untouched.
      backingKeystore = createMemoryWrappingKeyKeystore();
    },
    hostOverrides: {
      createLocalKeyring: undefined,
      createLocalKeyringManifestStore: () => manifestStore,
      createWrappingKeyKeystore: () => keystore,
    },
    localIdentityNamespace: options.localIdentityNamespace,
    waitOptions: KEYSTORE_WAIT_OPTIONS,
    workflows: {
      deleteAccount: async (sdk) => {
        sdk.session.setContext({ authToken: null, isAuthenticated: false });
        return BASE_DELETE_ACCOUNT_RESULT;
      },
      getAccountDeletionStatus: async () => BASE_ACCOUNT_DELETION_STATUS,
    },
  });

  await act(async () => {
    expect(await runtime.identityRef.current?.generateKey()).toBe(true);
  });
  const preSession = await runtime.lockRef.current
    ?.createLocalKeyring?.()
    .getOrCreateSession(SQLITE_SCOPE);
  preSession?.dispose();
  authenticateDeleteAccountSession(runtime.tearleads);

  return {
    ...runtime,
    getWipeCalls: () => wipeCalls,
    manifestStore,
    submitDelete: async () => {
      fireEvent.click(
        runtime.view.getByRole("button", { name: "Delete Account" }),
      );
      await openAndSubmitAccountDeletion(runtime.view, KEYSTORE_WAIT_OPTIONS);
    },
  };
}

test(
  "Deleting last identity with native keystore wipe clears keyring manifests and clears receipt when a new identity is created",
  async () => {
    const ctx = await startNativeKeystoreDeletion({
      localIdentityNamespace: "delete-account-native-keystore-test",
    });
    try {
      expect(await ctx.manifestStore.loadManifest(SQLITE_SCOPE)).not.toBeNull();
      await ctx.submitDelete();
      await waitFor(
        () =>
          expect(
            ctx.view.getByText("Account permanently deleted"),
          ).toBeTruthy(),
        KEYSTORE_WAIT_OPTIONS,
      );
      expect(ctx.getWipeCalls()).toBe(1);
      expect(await ctx.manifestStore.loadManifest(SQLITE_SCOPE)).toBeNull();

      const postSession = await ctx.lockRef.current
        ?.createLocalKeyring?.()
        .getOrCreateSession(SQLITE_SCOPE);
      expect(postSession).toBeTruthy();
      postSession?.dispose();

      // Generating a new signed-out identity immediately clears the stale receipt
      // so "Start fresh" cannot wipe the newly created identity.
      await act(async () => {
        expect(await ctx.identityRef.current?.generateKey()).toBe(true);
      });
      expect(ctx.tearleads.identity.signingFingerprint).toBeTruthy();
      await waitFor(() => {
        expect(ctx.view.queryByText("Account permanently deleted")).toBeNull();
        expect(
          ctx.view.queryByRole("button", { name: "Start fresh" }),
        ).toBeNull();
      }, KEYSTORE_WAIT_OPTIONS);
    } finally {
      ctx.restore();
    }
  },
  KEYSTORE_TEST_TIMEOUT_MS,
);

test(
  "Deleting last identity in one namespace preserves shared keyring scopes and skips clearNativeCache when another namespace has saved identities",
  async () => {
    const sibling: {
      fingerprint: string;
      keyring: ReturnType<typeof createLocalKeyring> | null;
      repo: LocalIdentityRepository | null;
    } = { fingerprint: "", keyring: null, repo: null };

    const ctx = await startNativeKeystoreDeletion({
      beforeRender: async ({ keystore, manifestStore }) => {
        const siblingNamespace = "delete-account-sibling-right";
        sibling.keyring = createLocalKeyring({ keystore, manifestStore });
        sibling.repo = new LocalIdentityRepository({
          identityKeys: testEngineIdentityKeys,
          keyring: sibling.keyring,
          scope: localIdentityScope(siblingNamespace),
          storage: localStorage,
          storageKey: `tearleads.local-identity-registry:${siblingNamespace}`,
        });
        const siblingPkg = await createIdentityKeyPackage(
          await testEngineIdentityKeys.create(),
        );
        sibling.fingerprint = siblingPkg.signingFingerprint;
        await sibling.repo.upsert(siblingPkg);
        const preBlob = await sibling.keyring.getOrCreateSession(BLOB_SCOPE);
        preBlob.dispose();
      },
      localIdentityNamespace: "delete-account-sibling-left",
    });
    try {
      await ctx.submitDelete();
      await waitFor(
        () =>
          expect(
            ctx.view.getByText("Account permanently deleted"),
          ).toBeTruthy(),
        KEYSTORE_WAIT_OPTIONS,
      );
      expect(ctx.getWipeCalls()).toBe(0);
      expect(
        ctx.view.queryByRole("button", { name: "Start fresh" }),
      ).toBeNull();
      expect(await ctx.manifestStore.loadManifest(SQLITE_SCOPE)).not.toBeNull();
      expect(await ctx.manifestStore.loadManifest(BLOB_SCOPE)).not.toBeNull();
      expect((await sibling.repo?.load())?.activeSigningFingerprint).toBe(
        sibling.fingerprint,
      );
      const postSqlite = await sibling.keyring?.loadSession(SQLITE_SCOPE);
      expect(postSqlite).not.toBeNull();
      postSqlite?.dispose();
    } finally {
      sibling.keyring?.close?.();
      ctx.restore();
    }
  },
  KEYSTORE_TEST_TIMEOUT_MS,
);

test(
  "Retrying local cleanup after clearAllKeyringSessions fails still clears manifests, runs clearNativeCache, and reports wasLastIdentity",
  async () => {
    const ctx = await startNativeKeystoreDeletion({
      failSqliteDeleteOnce: true,
      localIdentityNamespace: "delete-account-keyring-retry-test",
    });
    try {
      await ctx.submitDelete();
      await waitFor(
        () =>
          expect(
            ctx.view.getByText("Account deleted — finish local cleanup"),
          ).toBeTruthy(),
        KEYSTORE_WAIT_OPTIONS,
      );
      // Raw internal error must not leak; fallback copy is shown and clearNativeCache did not run yet.
      expect(ctx.view.queryByText(/OS keychain temporarily busy/u)).toBeNull();
      expect(ctx.getWipeCalls()).toBe(0);

      fireEvent.click(
        ctx.view.getByRole("button", { name: "Retry local cleanup" }),
      );
      await waitFor(
        () =>
          expect(
            ctx.view.getByText("Account permanently deleted"),
          ).toBeTruthy(),
        KEYSTORE_WAIT_OPTIONS,
      );
      expect(ctx.getWipeCalls()).toBe(1);
      expect(await ctx.manifestStore.loadManifest(SQLITE_SCOPE)).toBeNull();
      expect(
        ctx.view.getByRole("button", { name: "Start fresh" }),
      ).toBeTruthy();
    } finally {
      ctx.restore();
    }
  },
  KEYSTORE_TEST_TIMEOUT_MS,
);

test(
  "Start fresh refuses device reset if another tab created an identity in the same namespace",
  async () => {
    const ns = "delete-account-cross-tab-test";
    const ctx = await startNativeKeystoreDeletion({
      localIdentityNamespace: ns,
    });
    const resetSpy = spyOn(
      deviceReset,
      "requestDeviceReset",
    ).mockImplementation(() => {});
    try {
      await ctx.submitDelete();
      await waitFor(
        () =>
          expect(
            ctx.view.getByRole("button", { name: "Start fresh" }),
          ).toBeTruthy(),
        KEYSTORE_WAIT_OPTIONS,
      );
      // Simulate another tab persisting a newly created identity in the same namespace.
      localStorage.setItem(
        `tearleads.local-identity-registry:${ns}`,
        "other-tab-envelope",
      );
      fireEvent.click(ctx.view.getByRole("button", { name: "Start fresh" }));
      expect(resetSpy).not.toHaveBeenCalled();
      expect(ctx.view.queryByText("Account permanently deleted")).toBeNull();
    } finally {
      resetSpy.mockRestore();
      ctx.restore();
    }
  },
  KEYSTORE_TEST_TIMEOUT_MS,
);

test(
  "PIN Lock disables set/clear during account deletion lock while keeping unlock available",
  async () => {
    const originalIndexedDB = globalThis.indexedDB;
    const hadIndexedDB = "indexedDB" in globalThis;
    const originalWebSocket = globalThis.WebSocket;
    Reflect.set(globalThis, "indexedDB", createFakeIndexedDb());
    Reflect.set(globalThis, "WebSocket", TestWebSocket);
    const handles: {
      identity: ReturnType<typeof useIdentity> | null;
      lock: ReturnType<typeof useLocalKeyringLock> | null;
    } = { identity: null, lock: null };
    function PinProbe() {
      handles.identity = useIdentity();
      handles.lock = useLocalKeyringLock();
      return null;
    }
    try {
      const hostConfig = createIdentityManagerHostConfig({
        browserManagedKeyring: true,
      }).withOverrides({
        localIdentityNamespace: "delete-account-pin-lock-test",
      });
      const view = render(
        <IdentityManagerTestRuntime
          hostConfig={hostConfig}
          onTearleadsReady={() => {}}
        >
          <PinProbe />
          <IdentityManagerPinCodeSection locked />
        </IdentityManagerTestRuntime>,
      );
      await waitFor(
        () => expect(handles.lock?.canManagePinCode).toBe(true),
        KEYSTORE_WAIT_OPTIONS,
      );
      await act(async () => {
        expect(await handles.identity?.generateKey()).toBe(true);
      });
      await act(async () => {
        expect(await handles.lock?.setPinCode("824913")).toBe(true);
      });
      expect(
        view.getByText(/Finish account deletion cleanup before changing PIN/u),
      ).toBeTruthy();
      expect(
        (view.getByRole("button", { name: "Change PIN" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true);
      expect(
        (view.getByRole("button", { name: "Clear PIN" }) as HTMLButtonElement)
          .disabled,
      ).toBe(true);

      act(() => {
        expect(handles.lock?.lock()).toBe(true);
      });
      expect(
        (
          (await view.findByRole(
            "button",
            { name: "Unlock" },
            KEYSTORE_WAIT_OPTIONS,
          )) as HTMLButtonElement
        ).disabled,
      ).toBe(false);
    } finally {
      Reflect.set(globalThis, "WebSocket", originalWebSocket);
      if (hadIndexedDB) Reflect.set(globalThis, "indexedDB", originalIndexedDB);
      else Reflect.deleteProperty(globalThis, "indexedDB");
    }
  },
  KEYSTORE_TEST_TIMEOUT_MS,
);
