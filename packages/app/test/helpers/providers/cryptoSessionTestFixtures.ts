import { expect, spyOn } from "bun:test";
import {
  createEngineRuntimeShell,
  createMemoryBlobStore,
  type LocalKeyring,
  type LocalKeyringScope,
  type Tearleads,
} from "@tearleads/client-sdk";
import { generateSigningSeedAndKeyPair } from "@tearleads/crypto";
import * as SessionPersistence from "../../../src/providers/crypto/localCryptoSessionPersistence";
import {
  type LocalCryptoSessionPersistence,
  localCryptoSessionStorageKey,
  type PersistedCryptoSessionContext,
  persistCryptoSession,
} from "../../../src/providers/crypto/localCryptoSessionPersistence";
import { localIdentityScope } from "../../../src/providers/local-keyring/localKeyringScopes";
import { createSharedMemoryLocalKeyringFactory } from "../identity/sharedMemoryLocalKeyring";
import {
  createMemoryKeyValueStorage,
  type MemoryKeyValueStorage,
} from "./memoryStorage";

export function createPersistedCryptoSessionContext(
  overrides: Partial<PersistedCryptoSessionContext> = {},
): PersistedCryptoSessionContext {
  return {
    authToken: "token-1",
    containerId: "container-1",
    defaultOrganizationId: "org-1",
    isAuthenticated: true,
    isRoot: false,
    organizationId: "org-1",
    pendingInitialSignIn: false,
    rootAcknowledgments: [],
    twoFactorDeviceToken: null,
    userId: "user-1",
    ...overrides,
  };
}

export async function createCryptoSessionPersistenceFixture(options: {
  readonly namespacePrefix: string;
  readonly seedKeyringSession?: boolean;
  readonly signingFingerprint: string;
}): Promise<{
  readonly keyring: LocalKeyring;
  readonly localPersistence: LocalCryptoSessionPersistence;
  readonly namespace: string;
  readonly persistenceFor: (
    signingFingerprint: string,
  ) => LocalCryptoSessionPersistence;
  readonly scope: LocalKeyringScope;
  readonly signingFingerprint: string;
  readonly storage: MemoryKeyValueStorage;
  readonly storageKey: string;
  readonly storeIdentity: () => Promise<void>;
  readonly values: Map<string, string>;
}> {
  const namespace = `${options.namespacePrefix}-${crypto.randomUUID()}`;
  const keyring = createSharedMemoryLocalKeyringFactory()();
  const scope = localIdentityScope(namespace);
  const storeIdentity = async () => {
    (await keyring.getOrCreateSession(scope)).dispose();
  };
  if (options.seedKeyringSession !== false) {
    await storeIdentity();
  }
  const storage = createMemoryKeyValueStorage();
  const persistenceFor = (
    signingFingerprint: string,
  ): LocalCryptoSessionPersistence => ({
    keyring,
    scope,
    storage,
    storageKey: localCryptoSessionStorageKey(namespace, signingFingerprint),
  });
  const localPersistence = persistenceFor(options.signingFingerprint);

  return {
    keyring,
    localPersistence,
    namespace,
    persistenceFor,
    scope,
    signingFingerprint: options.signingFingerprint,
    storage,
    storageKey: localPersistence.storageKey,
    storeIdentity,
    values: storage.values,
  };
}

export async function createPersistedReloadSessionFixture(options: {
  readonly namespacePrefix: string;
  readonly signingFingerprint: string;
  readonly twoFactorDeviceToken?: string | null;
}) {
  const base = await createCryptoSessionPersistenceFixture({
    namespacePrefix: options.namespacePrefix,
    signingFingerprint: options.signingFingerprint,
  });
  const context = createPersistedCryptoSessionContext({
    containerId: "pre-restore-root",
    rootAcknowledgments: [
      {
        organizationId: "org-1",
        rootContainerId: "server-root",
        signingFingerprint: options.signingFingerprint,
        userId: "user-1",
      },
    ],
    twoFactorDeviceToken: options.twoFactorDeviceToken ?? null,
  });
  expect(
    await persistCryptoSession({
      context,
      localPersistence: base.localPersistence,
      signingFingerprint: options.signingFingerprint,
    }),
  ).toBe(true);
  return {
    ...base,
    context,
    sessionState: { ...context, userIdAcknowledged: true },
  };
}

export async function createIdentityRuntimeShell(
  signingFingerprint: string,
): Promise<Tearleads> {
  const sdk = createEngineRuntimeShell({
    blobStoreFactory: () => createMemoryBlobStore(),
  });
  await sdk.identity.setKeyPairs({
    encapsulationKeyPair: null,
    signingFingerprint,
    signingKeyPair: generateSigningSeedAndKeyPair(),
  });
  return sdk;
}

export function mockCryptoSessionPersistenceSpies(
  restored: Promise<PersistedCryptoSessionContext | null>,
): Array<() => void> {
  const spies = [
    spyOn(
      SessionPersistence,
      "useLocalCryptoSessionPersistence",
    ).mockReturnValue({} as LocalCryptoSessionPersistence),
    spyOn(SessionPersistence, "restorePersistedCryptoSession").mockReturnValue(
      restored,
    ),
    spyOn(
      SessionPersistence,
      "queueCryptoSessionPersistence",
    ).mockResolvedValue(true),
  ];
  return spies.map((spy) => () => spy.mockRestore());
}
