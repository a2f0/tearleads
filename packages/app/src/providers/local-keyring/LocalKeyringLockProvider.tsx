import {
  createBrowserLocalKeyringManifestStore,
  type LocalKeyringManifestStore,
} from "@tearleads/client-sdk";
import {
  createContext,
  type Dispatch,
  type PropsWithChildren,
  type SetStateAction,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useAppHostConfig } from "../host/AppHostConfigProvider";
import {
  type LocalKeyringLockContextValue,
  useClearPinCodeAction,
  useDynamicLocalKeyringFactory,
  useLocalKeyringLockContextValue,
  useLockAction,
  useSetPinCodeAction,
  useUnlockAction,
  useVerifyPinCodeAction,
} from "./localKeyringLockActions";
import {
  getBrowserStorage,
  hasPinWrappedManifest,
  initialLockSnapshot,
  isLocalKeyringPinSupported,
  type LocalKeyringLockEnvironment,
  type LockState,
  pinCodeConfigKey,
} from "./localKeyringLockSupport";
import { appLocalKeyringScopes } from "./localKeyringScopes";

interface LocalKeyringLockRuntime {
  readonly lockState: LockState;
  readonly setLockState: Dispatch<SetStateAction<LockState>>;
  readonly setUnlockedPinCode: Dispatch<SetStateAction<string | null>>;
  readonly unlockedPinCode: string | null;
}

const LocalKeyringLockContext =
  createContext<LocalKeyringLockContextValue | null>(null);
const DEFAULT_PIN_CODE_CONFIG_NAMESPACE = "default";

/**
 * Browser manifest store wrapper that opens and closes its IndexedDB handle
 * per operation. Keeping no persistent connection on the provider avoids both
 * WKWebView connection-churn hangs and React `<StrictMode>` double-mount
 * closing a memoized `IndexedDbStoreConnection` out from under later reads.
 */
function createAutoClosingBrowserManifestStore(): LocalKeyringManifestStore {
  async function withStore<T>(
    run: (store: LocalKeyringManifestStore) => Promise<T>,
  ): Promise<T> {
    const store = createBrowserLocalKeyringManifestStore();
    try {
      return await run(store);
    } finally {
      store.close?.();
    }
  }
  return {
    createManifestIfAbsent: (manifest) =>
      withStore((store) =>
        store.createManifestIfAbsent
          ? store.createManifestIfAbsent(manifest)
          : store
              .saveManifest(manifest)
              .then(() => ({ created: true, manifest })),
      ),
    deleteManifest: (scope) =>
      withStore((store) => store.deleteManifest(scope)),
    loadManifest: (scope) => withStore((store) => store.loadManifest(scope)),
    saveManifest: (manifest) =>
      withStore((store) => store.saveManifest(manifest)),
  };
}

function useLocalKeyringLockEnvironment(): LocalKeyringLockEnvironment {
  const hostConfig = useAppHostConfig();
  const storage = useMemo(() => getBrowserStorage(), []);
  const diagnostics = hostConfig.diagnostics;
  const localIdentityNamespace = hostConfig.localIdentityNamespace ?? null;
  const hostCreateLocalKeyring = hostConfig.createLocalKeyring;
  const hostCreateLocalKeyringManifestStore =
    hostConfig.createLocalKeyringManifestStore;
  const hostCreateWrappingKeyKeystore = hostConfig.createWrappingKeyKeystore;
  const keyMaterialStorage = hostConfig.localKeyringKeyMaterialStorage;
  // A host that supplies its own complete keyring owns wrapping entirely, so
  // this provider has nothing to re-wrap and PIN locking cannot apply. A host
  // that injects a wrapping-key keystore (OS Keychain / Android Keystore) or
  // key-material mode still lets this provider compose PIN wrapping on top.
  const hostManaged = hostCreateLocalKeyring !== undefined;
  const canManagePinCode =
    !hostManaged &&
    isLocalKeyringPinSupported({
      createLocalKeyringManifestStore: hostCreateLocalKeyringManifestStore,
      createWrappingKeyKeystore: hostCreateWrappingKeyKeystore,
      storage,
    });
  const pinCodeConfigNamespace = canManagePinCode
    ? (localIdentityNamespace ?? DEFAULT_PIN_CODE_CONFIG_NAMESPACE)
    : null;
  const manifestStore = useMemo(
    () =>
      canManagePinCode
        ? hostCreateLocalKeyringManifestStore
          ? hostCreateLocalKeyringManifestStore()
          : createAutoClosingBrowserManifestStore()
        : null,
    [canManagePinCode, hostCreateLocalKeyringManifestStore],
  );
  const scopes = useMemo(
    () => appLocalKeyringScopes(localIdentityNamespace),
    [localIdentityNamespace],
  );

  return useMemo(
    () => ({
      canManagePinCode,
      diagnostics,
      hostCreateLocalKeyring,
      hostCreateLocalKeyringManifestStore,
      hostCreateWrappingKeyKeystore,
      keyMaterialStorage,
      manifestStore,
      pinCodeConfigNamespace,
      scopes,
      storage,
    }),
    [
      canManagePinCode,
      diagnostics,
      hostCreateLocalKeyring,
      hostCreateLocalKeyringManifestStore,
      hostCreateWrappingKeyKeystore,
      keyMaterialStorage,
      manifestStore,
      pinCodeConfigNamespace,
      scopes,
      storage,
    ],
  );
}

function useLocalKeyringLockRuntime(
  environment: LocalKeyringLockEnvironment,
): LocalKeyringLockRuntime {
  const [unlockedPinCode, setUnlockedPinCode] = useState<string | null>(null);
  const [lockState, setLockState] = useState<LockState>(() => ({
    ...initialLockSnapshot({
      createLocalKeyringManifestStore:
        environment.hostCreateLocalKeyringManifestStore,
      createWrappingKeyKeystore: environment.hostCreateWrappingKeyKeystore,
      hostManaged: environment.hostCreateLocalKeyring !== undefined,
      namespace: environment.pinCodeConfigNamespace,
      storage: environment.storage,
    }),
    revision: 0,
  }));
  const latestRefreshId = useRef(0);

  const refresh = useCallback(async () => {
    const refreshId = latestRefreshId.current + 1;
    latestRefreshId.current = refreshId;

    // Revision is also the cache identity for the live keyring. Advancing it
    // for an unchanged refresh would close IndexedDB underneath concurrent
    // startup work such as identity restore and SQLite key derivation.
    if (
      !environment.canManagePinCode ||
      !environment.manifestStore ||
      !environment.pinCodeConfigNamespace
    ) {
      setLockState((current) =>
        !current.pinCodeEnabled && current.status === "unavailable"
          ? current
          : {
              pinCodeEnabled: false,
              revision: current.revision + 1,
              status: "unavailable",
            },
      );
      return;
    }

    const enabled = await hasPinWrappedManifest({
      manifestStore: environment.manifestStore,
      scopes: environment.scopes,
    });
    if (refreshId !== latestRefreshId.current) {
      return;
    }

    if (!enabled) {
      environment.storage?.removeItem(
        pinCodeConfigKey(environment.pinCodeConfigNamespace),
      );
    }

    const status = enabled && !unlockedPinCode ? "locked" : "unlocked";
    setLockState((current) =>
      current.pinCodeEnabled === enabled && current.status === status
        ? current
        : {
            pinCodeEnabled: enabled,
            revision: current.revision + 1,
            status,
          },
    );
  }, [environment, unlockedPinCode]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return {
    lockState,
    setLockState,
    setUnlockedPinCode,
    unlockedPinCode,
  };
}

export function LocalKeyringLockProvider({ children }: PropsWithChildren) {
  const environment = useLocalKeyringLockEnvironment();
  const runtime = useLocalKeyringLockRuntime(environment);
  const verifyPinCode = useVerifyPinCodeAction(environment);
  const createLocalKeyring = useDynamicLocalKeyringFactory({
    environment,
    lockState: runtime.lockState,
    unlockedPinCode: runtime.unlockedPinCode,
  });
  const unlock = useUnlockAction({
    environment,
    setLockState: runtime.setLockState,
    setUnlockedPinCode: runtime.setUnlockedPinCode,
  });
  const lock = useLockAction({
    lockState: runtime.lockState,
    setLockState: runtime.setLockState,
    setUnlockedPinCode: runtime.setUnlockedPinCode,
  });
  const setPinCode = useSetPinCodeAction({
    environment,
    setLockState: runtime.setLockState,
    setUnlockedPinCode: runtime.setUnlockedPinCode,
    unlockedPinCode: runtime.unlockedPinCode,
  });
  const clearPinCode = useClearPinCodeAction({
    environment,
    setLockState: runtime.setLockState,
    setUnlockedPinCode: runtime.setUnlockedPinCode,
  });

  const value = useLocalKeyringLockContextValue({
    clearPinCode,
    createLocalKeyring,
    environment,
    lock,
    lockState: runtime.lockState,
    setPinCode,
    unlock,
    verifyPinCode,
  });

  return (
    <LocalKeyringLockContext.Provider value={value}>
      {children}
    </LocalKeyringLockContext.Provider>
  );
}

export function useLocalKeyringLock(): LocalKeyringLockContextValue {
  const context = useContext(LocalKeyringLockContext);
  if (!context) {
    throw new Error(
      "useLocalKeyringLock must be used within LocalKeyringLockProvider.",
    );
  }

  return context;
}
