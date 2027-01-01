import { mock } from "bun:test";
import {
  createEngineRuntimeShell,
  createMemoryBlobStore,
  type LocalKeyring,
  type Tearleads,
} from "@tearleads/client-sdk";
import { renderHook } from "@testing-library/react";
import { useGenerateKey } from "../../../src/providers/identity/localIdentityGeneration";
import {
  LocalIdentityRepository,
  type LocalIdentityStorage,
} from "../../../src/providers/identity/localIdentityRegistry";
import {
  useImportLocalIdentity,
  useSwitchLocalIdentity,
} from "../../../src/providers/identity/localIdentitySwitching";
import { localIdentityScope } from "../../../src/providers/local-keyring/localKeyringScopes";
import type { useTearleads } from "../../../src/providers/sdk/TearleadsProvider";
import { testEngineIdentityKeys } from "../engine/testEngineIdentityKeys";
import { createSharedMemoryLocalKeyringFactory } from "../identity/sharedMemoryLocalKeyring";
import {
  createMemoryKeyValueStorage,
  type MemoryKeyValueStorage,
} from "./memoryStorage";

export function createIdentitySessionSnapshot(
  overrides: Partial<Tearleads["session"]["snapshot"]> = {},
): Tearleads["session"]["snapshot"] {
  return {
    authToken: "token-a",
    containerId: "container-a",
    defaultOrganizationId: "default-organization-a",
    isAuthenticated: true,
    isRoot: false,
    localRoot: null,
    organizationId: "organization-a",
    pendingInitialSignIn: false,
    rootAcknowledgments: [],
    signInRefusal: null,
    twoFactorDeviceToken: null,
    userId: "user-a",
    ...overrides,
  };
}

export function createTestIdentityRepository(options: {
  readonly keyring?: LocalKeyring;
  readonly namespace: string;
  readonly storage?: LocalIdentityStorage;
  readonly storageKey?: string;
}): {
  readonly keyring: LocalKeyring;
  readonly memoryStorage: MemoryKeyValueStorage | null;
  readonly repository: LocalIdentityRepository;
  readonly scope: ReturnType<typeof localIdentityScope>;
} {
  const keyring = options.keyring ?? createSharedMemoryLocalKeyringFactory()();
  const scope = localIdentityScope(options.namespace);
  const memoryStorage = options.storage ? null : createMemoryKeyValueStorage();
  const storage = options.storage ?? memoryStorage;
  if (!storage) {
    throw new Error("Expected storage for LocalIdentityRepository.");
  }
  const repository = new LocalIdentityRepository({
    identityKeys: testEngineIdentityKeys,
    keyring,
    scope,
    storage,
    storageKey: options.storageKey ?? "identities",
  });
  return { keyring, memoryStorage, repository, scope };
}

export function createQuietTestTearleads(logs?: string[]): Tearleads {
  return createEngineRuntimeShell({
    blobStore: createMemoryBlobStore(),
    ...(logs
      ? {
          logger: {
            log: (message) => logs.push(message),
            logError: () => undefined,
          },
        }
      : {}),
  });
}

export function createIdentityTransitionRefs() {
  return {
    generationIdRef: { current: 0 },
    generationInFlight: { current: false },
    transitionInFlightRef: { current: false },
  };
}

type GenerateKeyInput = Parameters<typeof useGenerateKey>[0];
export function renderGenerateKeyAction(
  overrides: Partial<GenerateKeyInput> & Pick<GenerateKeyInput, "tearleads">,
): {
  readonly generateKey: ReturnType<typeof useGenerateKey>["generateKey"];
  readonly latest: () => ReturnType<typeof useGenerateKey>;
  readonly refs: ReturnType<typeof createIdentityTransitionRefs>;
  readonly unmount: () => void;
} {
  const refs = createIdentityTransitionRefs();
  const view = renderHook(() =>
    useGenerateKey({
      ensureIdentityDatabaseReady: async () => undefined,
      generationIdRef: refs.generationIdRef,
      generationInFlight: refs.generationInFlight,
      identityKeys: testEngineIdentityKeys,
      persistLocalIdentity: async () => undefined,
      ...overrides,
    }),
  );
  return {
    generateKey: (options) => view.result.current.generateKey(options),
    latest: () => view.result.current,
    refs,
    unmount: view.unmount,
  };
}

function createBaseTransitionHookOptions(
  refs: ReturnType<typeof createIdentityTransitionRefs>,
) {
  return {
    clearDatabase: () => undefined,
    ensureIdentityDatabaseReady: async () => undefined,
    generationIdRef: refs.generationIdRef,
    generationInFlight: refs.generationInFlight,
    onIdentitiesChanged: () => undefined,
    persistSessionBeforeIdentityTransition: async () => undefined,
    setTransitionInFlight: () => undefined,
    transitionInFlightRef: refs.transitionInFlightRef,
  };
}

type ImportIdentityInput = Parameters<typeof useImportLocalIdentity>[0];
export function renderImportLocalIdentityAction(
  overrides: Partial<ImportIdentityInput> &
    Pick<ImportIdentityInput, "tearleads">,
): {
  readonly importIdentity: ReturnType<typeof useImportLocalIdentity>;
  readonly refs: ReturnType<typeof createIdentityTransitionRefs>;
} {
  const refs = createIdentityTransitionRefs();
  const view = renderHook(() =>
    useImportLocalIdentity({
      ...createBaseTransitionHookOptions(refs),
      identityKeys: testEngineIdentityKeys,
      localPersistence: null,
      ...overrides,
    }),
  );
  return {
    importIdentity: (pkg) => view.result.current(pkg),
    refs,
  };
}

type SwitchIdentityInput = Parameters<typeof useSwitchLocalIdentity>[0];
export function renderSwitchLocalIdentityAction(
  overrides: Partial<SwitchIdentityInput> &
    Pick<SwitchIdentityInput, "localPersistence" | "tearleads">,
): {
  readonly refs: ReturnType<typeof createIdentityTransitionRefs>;
  readonly switchIdentity: ReturnType<typeof useSwitchLocalIdentity>;
} {
  const refs = createIdentityTransitionRefs();
  const view = renderHook(() =>
    useSwitchLocalIdentity({
      ...createBaseTransitionHookOptions(refs),
      ...overrides,
    }),
  );
  return {
    refs,
    switchIdentity: (fp) => view.result.current(fp),
  };
}

function createPairingSwitchKeyPackage(signingFingerprint: string) {
  return {
    createdAt: "2026-12-04T00:00:00.000Z",
    format: "tearleads.identity-key-package" as const,
    rootRecoveryPublicKey: "rk",
    rootSigningPublicKey: "sk",
    signingFingerprint,
    version: 2 as const,
  };
}

export function createMockPairingSwitchTearleads(options: {
  readonly finishPairing: (
    pairingId: string,
    callOptions?: unknown,
  ) => Promise<unknown>;
  readonly oldFingerprint: string;
  readonly onDispose?: () => void;
  readonly onEventsClear?: () => void;
  readonly onExport?: () => void;
  readonly onSetContext?: (ctx: unknown) => void;
  readonly onSetKeyPairs?: () => Promise<void> | void;
}) {
  const previousKeyPackage = createPairingSwitchKeyPackage(
    options.oldFingerprint,
  );
  let liveFingerprint: string | null = options.oldFingerprint;
  const restoredSessions: unknown[] = [];

  const tearleads = {
    devices: {
      finishPairing: mock(options.finishPairing),
    },
    dispose: mock(() => {
      options.onDispose?.();
    }),
    events: {
      clear: mock(() => {
        options.onEventsClear?.();
      }),
    },
    identity: {
      exportKeyPackage: mock(async () => {
        options.onExport?.();
        return previousKeyPackage;
      }),
      importKeyPackage: mock(async () => {
        liveFingerprint = options.oldFingerprint;
        return { signingFingerprint: options.oldFingerprint };
      }),
      setKeyPairs: mock(async () => {
        liveFingerprint = null;
        await options.onSetKeyPairs?.();
      }),
      get signingFingerprint() {
        return liveFingerprint;
      },
    },
    logError: mock(() => undefined),
    session: {
      setContext: mock((ctx: unknown) => {
        restoredSessions.push(ctx);
        options.onSetContext?.(ctx);
      }),
      snapshot: {
        authToken: "old-token",
        containerId: "c-old",
        defaultOrganizationId: "org-old",
        isAuthenticated: true,
        isRoot: false,
        organizationId: "org-old",
        rootAcknowledgments: [],
        twoFactorDeviceToken: null,
        userId: "u-old",
      },
    },
  } as unknown as ReturnType<typeof useTearleads>;

  return {
    getLiveFingerprint: () => liveFingerprint,
    previousKeyPackage,
    restoredSessions,
    setLiveFingerprint: (fp: string | null) => {
      liveFingerprint = fp;
    },
    tearleads,
  };
}
