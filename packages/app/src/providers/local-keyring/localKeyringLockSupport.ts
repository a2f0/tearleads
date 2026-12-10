import {
  createBrowserLocalKeyring,
  createBrowserLocalKeyringManifestStore,
  createIndexedDbWrappingKeyKeystore,
  createLocalKeyring,
  createPinCodeBrowserLocalKeyring,
  createPinCodeWrappingKeyKeystore,
  isPinCodeWrappedLocalSecretEnvelope,
  type LocalKeyring,
  type LocalKeyringManifest,
  type LocalKeyringManifestStore,
  type LocalKeyringScope,
  type LocalSecretContext,
  type WrappingKeyKeystore,
  type WrappingKeyMaterialStorage,
} from "@tearleads/client-sdk";
import type { AppDiagnostics } from "../../host/AppDiagnostics";
import { getLocalStorage } from "../../utils/storedPreference";

export type LocalKeyringLockStatus = "unavailable" | "unlocked" | "locked";
export type BrowserStorage = Pick<
  Storage,
  "getItem" | "removeItem" | "setItem"
>;

export interface LockSnapshot {
  readonly pinCodeEnabled: boolean;
  readonly status: LocalKeyringLockStatus;
}

export interface LockState extends LockSnapshot {
  readonly revision: number;
}

/** A keyring factory whose implementation cache can be retired after a hang. */
export type LocalKeyringFactory = (() => LocalKeyring) & {
  readonly invalidateCachedKeyring?: () => void;
};

export interface LocalKeyringLockEnvironment {
  readonly canManagePinCode: boolean;
  /**
   * Where PIN-action failures are reported. This provider mounts outside
   * `LogProvider`, so it cannot route them through `useLog` like the rest of
   * the app; undefined in shells and tests without a diagnostics adapter.
   */
  readonly diagnostics: AppDiagnostics | undefined;
  readonly hostCreateLocalKeyring: (() => LocalKeyring) | undefined;
  readonly hostCreateLocalKeyringManifestStore:
    | (() => LocalKeyringManifestStore)
    | undefined;
  readonly hostCreateWrappingKeyKeystore:
    | (() => WrappingKeyKeystore)
    | undefined;
  /**
   * How the fallback IndexedDB wrapping key is persisted when no
   * `hostCreateWrappingKeyKeystore` is supplied. Every keystore built here
   * threads either the host keystore factory or this mode through so the PIN
   * and non-PIN keyrings agree on the wrapping backend they read and write.
   */
  readonly keyMaterialStorage: WrappingKeyMaterialStorage | undefined;
  readonly manifestStore: LocalKeyringManifestStore | null;
  readonly pinCodeConfigNamespace: string | null;
  readonly scopes: readonly LocalKeyringScope[];
  readonly storage: BrowserStorage | null;
}

type ManageableLockEnvironment = LocalKeyringLockEnvironment & {
  readonly manifestStore: LocalKeyringManifestStore;
  readonly pinCodeConfigNamespace: string;
};

// The gate every PIN action shares: management enabled for this shell, a
// manifest store and config namespace to act on, and a non-empty PIN.
export function canRunPinCodeAction(
  environment: LocalKeyringLockEnvironment,
  pinCode: string,
): environment is ManageableLockEnvironment {
  return Boolean(
    environment.canManagePinCode &&
      environment.manifestStore &&
      environment.pinCodeConfigNamespace &&
      pinCode,
  );
}

const PIN_CODE_CONFIG_PREFIX = "tearleads.local-keyring.pin-code:";

export function pinCodeConfigKey(namespace: string): string {
  return `${PIN_CODE_CONFIG_PREFIX}${namespace}`;
}

export function getBrowserStorage(): BrowserStorage | null {
  return getLocalStorage();
}

function isBrowserKeyringSupported(storage: BrowserStorage | null): boolean {
  return typeof globalThis.indexedDB !== "undefined" && storage !== null;
}

export function isLocalKeyringPinSupported(input: {
  readonly createLocalKeyringManifestStore?:
    | (() => LocalKeyringManifestStore)
    | undefined;
  readonly createWrappingKeyKeystore?: (() => WrappingKeyKeystore) | undefined;
  readonly storage: BrowserStorage | null;
}): boolean {
  if (
    input.createWrappingKeyKeystore &&
    input.createLocalKeyringManifestStore
  ) {
    return true;
  }
  if (input.createWrappingKeyKeystore) {
    return (
      typeof globalThis.indexedDB !== "undefined" || input.storage !== null
    );
  }
  return isBrowserKeyringSupported(input.storage);
}

/**
 * The host-supplied keyring when the shell injects a factory; otherwise the
 * browser keyring when the environment supports it (IndexedDB plus browser
 * storage); otherwise null.
 */
export function createHostLocalKeyring(input: {
  readonly createLocalKeyring: (() => LocalKeyring) | undefined;
  readonly storage: BrowserStorage | null;
}): LocalKeyring | null {
  if (input.createLocalKeyring) {
    return input.createLocalKeyring();
  }
  return isBrowserKeyringSupported(input.storage)
    ? createBrowserLocalKeyring()
    : null;
}

function localSecretContext(
  manifest: LocalKeyringManifest,
): LocalSecretContext {
  return {
    purpose: "account-root",
    scope: manifest.scope,
  };
}

export interface PlainKeystoreOptions {
  readonly createWrappingKeyKeystore?: (() => WrappingKeyKeystore) | undefined;
  readonly keyMaterialStorage: WrappingKeyMaterialStorage | undefined;
}

export function createPlainKeystore(
  input: PlainKeystoreOptions,
): WrappingKeyKeystore {
  return input.createWrappingKeyKeystore
    ? input.createWrappingKeyKeystore()
    : createIndexedDbWrappingKeyKeystore({
        keyMaterialStorage: input.keyMaterialStorage,
      });
}

function createPinKeystore(input: {
  readonly createWrappingKeyKeystore?: (() => WrappingKeyKeystore) | undefined;
  readonly keyMaterialStorage: WrappingKeyMaterialStorage | undefined;
  readonly pinCode: string;
}): WrappingKeyKeystore {
  return createPinCodeWrappingKeyKeystore({
    innerKeystore: createPlainKeystore({
      createWrappingKeyKeystore: input.createWrappingKeyKeystore,
      keyMaterialStorage: input.keyMaterialStorage,
    }),
    pinCode: input.pinCode,
  });
}

function createLockedLocalKeyring(): LocalKeyring {
  return {
    close() {},
    async deleteSession() {
      throw new Error("Local keyring is locked.");
    },
    async getOrCreateSession() {
      throw new Error("Local keyring is locked.");
    },
    async loadSession() {
      return null;
    },
  };
}

export function createDynamicLocalKeyring(
  resolveLocalKeyring: () => LocalKeyring | null,
  closeLocalKeyring: () => void,
): LocalKeyring {
  let closed = false;

  function currentKeyring(): LocalKeyring {
    if (closed) {
      throw new Error("Local keyring is closed.");
    }
    const keyring = resolveLocalKeyring();
    return keyring ?? createLockedLocalKeyring();
  }

  return {
    close: () => {
      if (closed) {
        return;
      }
      closed = true;
      closeLocalKeyring();
    },
    deleteSession: (scope) => currentKeyring().deleteSession(scope),
    getOrCreateSession: (scope) => currentKeyring().getOrCreateSession(scope),
    loadSession: (scope) => currentKeyring().loadSession(scope),
  };
}

export function createBrowserLocalKeyringForPinCode(input: {
  readonly createLocalKeyringManifestStore?:
    | (() => LocalKeyringManifestStore)
    | undefined;
  readonly createWrappingKeyKeystore?: (() => WrappingKeyKeystore) | undefined;
  readonly keyMaterialStorage: WrappingKeyMaterialStorage | undefined;
  readonly pinCode: string | null;
}): LocalKeyring {
  const {
    createLocalKeyringManifestStore,
    createWrappingKeyKeystore,
    keyMaterialStorage,
    pinCode,
  } = input;
  if (createWrappingKeyKeystore || createLocalKeyringManifestStore) {
    const keystore = pinCode
      ? createPinKeystore({
          createWrappingKeyKeystore,
          keyMaterialStorage,
          pinCode,
        })
      : createPlainKeystore({
          createWrappingKeyKeystore,
          keyMaterialStorage,
        });
    const manifestStore = createLocalKeyringManifestStore
      ? createLocalKeyringManifestStore()
      : createBrowserLocalKeyringManifestStore();
    return createLocalKeyring({ keystore, manifestStore });
  }
  return pinCode
    ? createPinCodeBrowserLocalKeyring({ keyMaterialStorage, pinCode })
    : createBrowserLocalKeyring({ keyMaterialStorage });
}

/**
 * Binds a shell's keystore / manifest store / key-material mode into the
 * `(pinCode) => LocalKeyring` shape the dynamic keyring factory caches on. Kept
 * referentially stable by the caller so the cached keyring survives renders
 * that change nothing.
 */
export function browserLocalKeyringFactory(input: {
  readonly createLocalKeyringManifestStore?:
    | (() => LocalKeyringManifestStore)
    | undefined;
  readonly createWrappingKeyKeystore?: (() => WrappingKeyKeystore) | undefined;
  readonly keyMaterialStorage: WrappingKeyMaterialStorage | undefined;
}): (pinCode: string | null) => LocalKeyring {
  return (pinCode) =>
    createBrowserLocalKeyringForPinCode({
      createLocalKeyringManifestStore: input.createLocalKeyringManifestStore,
      createWrappingKeyKeystore: input.createWrappingKeyKeystore,
      keyMaterialStorage: input.keyMaterialStorage,
      pinCode,
    });
}

export function initialLockSnapshot(input: {
  readonly createLocalKeyringManifestStore?:
    | (() => LocalKeyringManifestStore)
    | undefined;
  readonly createWrappingKeyKeystore?: (() => WrappingKeyKeystore) | undefined;
  readonly hostManaged: boolean;
  readonly namespace: string | null;
  readonly storage: BrowserStorage | null;
}): LockSnapshot {
  if (
    input.hostManaged ||
    !input.namespace ||
    !isLocalKeyringPinSupported({
      createLocalKeyringManifestStore: input.createLocalKeyringManifestStore,
      createWrappingKeyKeystore: input.createWrappingKeyKeystore,
      storage: input.storage,
    })
  ) {
    return { pinCodeEnabled: false, status: "unavailable" };
  }

  const enabled =
    input.storage?.getItem(pinCodeConfigKey(input.namespace)) === "1";
  return {
    pinCodeEnabled: enabled,
    status: enabled ? "locked" : "unlocked",
  };
}

export async function hasPinWrappedManifest(input: {
  readonly manifestStore: LocalKeyringManifestStore;
  readonly scopes: readonly LocalKeyringScope[];
}): Promise<boolean> {
  for (const scope of input.scopes) {
    const manifest = await input.manifestStore.loadManifest(scope);
    if (
      manifest &&
      isPinCodeWrappedLocalSecretEnvelope(manifest.rootKeyEnvelope)
    ) {
      return true;
    }
  }

  return false;
}

async function rewrapManifest(input: {
  readonly manifest: LocalKeyringManifest;
  readonly manifestStore: LocalKeyringManifestStore;
  readonly sourceKeystore: WrappingKeyKeystore;
  readonly targetKeystore: WrappingKeyKeystore;
}): Promise<void> {
  const context = localSecretContext(input.manifest);
  const rootKey = await input.sourceKeystore.unwrapSecret({
    context,
    envelope: input.manifest.rootKeyEnvelope,
  });
  try {
    const handle = await input.targetKeystore.getOrCreateWrappingKey(
      input.manifest.scope,
    );
    await input.manifestStore.saveManifest({
      ...input.manifest,
      rootKeyEnvelope: await input.targetKeystore.wrapSecret({
        context,
        handle,
        plaintext: rootKey,
      }),
      updatedAt: new Date().toISOString(),
    });
  } finally {
    rootKey.fill(0);
  }
}

function sourceKeystoreForManifest(input: {
  readonly createWrappingKeyKeystore?: (() => WrappingKeyKeystore) | undefined;
  readonly keyMaterialStorage: WrappingKeyMaterialStorage | undefined;
  readonly manifest: LocalKeyringManifest;
  readonly pinCode: string | null;
}): WrappingKeyKeystore {
  if (!isPinCodeWrappedLocalSecretEnvelope(input.manifest.rootKeyEnvelope)) {
    return createPlainKeystore({
      createWrappingKeyKeystore: input.createWrappingKeyKeystore,
      keyMaterialStorage: input.keyMaterialStorage,
    });
  }
  if (!input.pinCode) {
    throw new Error("Current PIN code is required.");
  }

  return createPinKeystore({
    createWrappingKeyKeystore: input.createWrappingKeyKeystore,
    keyMaterialStorage: input.keyMaterialStorage,
    pinCode: input.pinCode,
  });
}

export async function rewrapExistingManifests(input: {
  readonly createWrappingKeyKeystore?: (() => WrappingKeyKeystore) | undefined;
  readonly keyMaterialStorage: WrappingKeyMaterialStorage | undefined;
  readonly manifestStore: LocalKeyringManifestStore;
  readonly scopes: readonly LocalKeyringScope[];
  readonly sourcePinCode: string | null;
  readonly targetKeystore: WrappingKeyKeystore;
}): Promise<void> {
  for (const scope of input.scopes) {
    const manifest = await input.manifestStore.loadManifest(scope);
    if (!manifest) {
      continue;
    }

    // One source keystore per manifest, each holding its own IDBDatabase until
    // closed. Leaking them matters most on the WKWebView shells this PIN path
    // newly reaches, where a later indexedDB.open() can hang outright rather
    // than merely wasting a handle. The target keystore spans every scope, so
    // its owner closes it, not this loop.
    const sourceKeystore = sourceKeystoreForManifest({
      createWrappingKeyKeystore: input.createWrappingKeyKeystore,
      keyMaterialStorage: input.keyMaterialStorage,
      manifest,
      pinCode: input.sourcePinCode,
    });
    try {
      await rewrapManifest({
        manifest,
        manifestStore: input.manifestStore,
        sourceKeystore,
        targetKeystore: input.targetKeystore,
      });
    } finally {
      sourceKeystore.close?.();
    }
  }
}

/**
 * Rewraps every managed manifest under a PIN keystore and reports whether any
 * manifest is now PIN-wrapped (false when no scope had a manifest to protect).
 */
export async function rewrapExistingManifestsWithPin(input: {
  readonly createWrappingKeyKeystore?: (() => WrappingKeyKeystore) | undefined;
  readonly keyMaterialStorage: WrappingKeyMaterialStorage | undefined;
  readonly manifestStore: LocalKeyringManifestStore;
  readonly pinCode: string;
  readonly scopes: readonly LocalKeyringScope[];
  readonly sourcePinCode: string | null;
}): Promise<boolean> {
  // Spans every scope, so rewrapExistingManifests cannot close it; this owner
  // does, to keep the WebView shells from accumulating IndexedDB connections.
  const targetKeystore = createPinKeystore({
    createWrappingKeyKeystore: input.createWrappingKeyKeystore,
    keyMaterialStorage: input.keyMaterialStorage,
    pinCode: input.pinCode,
  });
  try {
    await rewrapExistingManifests({
      createWrappingKeyKeystore: input.createWrappingKeyKeystore,
      keyMaterialStorage: input.keyMaterialStorage,
      manifestStore: input.manifestStore,
      scopes: input.scopes,
      sourcePinCode: input.sourcePinCode,
      targetKeystore,
    });
  } finally {
    targetKeystore.close?.();
  }

  return hasPinWrappedManifest({
    manifestStore: input.manifestStore,
    scopes: input.scopes,
  });
}

export async function verifyPinCode(input: {
  readonly createWrappingKeyKeystore?: (() => WrappingKeyKeystore) | undefined;
  readonly keyMaterialStorage: WrappingKeyMaterialStorage | undefined;
  readonly manifestStore: LocalKeyringManifestStore;
  readonly pinCode: string;
  readonly scopes: readonly LocalKeyringScope[];
}): Promise<boolean> {
  // Verification runs on every unlock attempt, so a leaked connection here
  // accumulates once per wrong PIN.
  const pinKeystore = createPinKeystore({
    createWrappingKeyKeystore: input.createWrappingKeyKeystore,
    keyMaterialStorage: input.keyMaterialStorage,
    pinCode: input.pinCode,
  });
  try {
    let verifiedAnyManifest = false;
    for (const scope of input.scopes) {
      const manifest = await input.manifestStore.loadManifest(scope);
      if (
        !manifest ||
        !isPinCodeWrappedLocalSecretEnvelope(manifest.rootKeyEnvelope)
      ) {
        continue;
      }

      let rootKey: Uint8Array<ArrayBuffer> | null = null;
      try {
        rootKey = await pinKeystore.unwrapSecret({
          context: localSecretContext(manifest),
          envelope: manifest.rootKeyEnvelope,
        });
      } catch {
        return false;
      } finally {
        rootKey?.fill(0);
      }
      verifiedAnyManifest = true;
    }

    return verifiedAnyManifest;
  } finally {
    pinKeystore.close?.();
  }
}
