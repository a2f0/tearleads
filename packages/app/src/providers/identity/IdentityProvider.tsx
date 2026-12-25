import type {
  EngineClient,
  EngineIdentityKeys,
  FinishDevicePairingOutcome,
  IdentitySnapshot,
  RecoverWithSeedPhraseOptions,
  RecoverWithSeedPhraseOutcome,
  RootPublicIdentity,
} from "@tearleads/client-sdk";
import type { EncapsulationKeyPair, SigningKeyPair } from "@tearleads/crypto";
import {
  createContext,
  type MutableRefObject,
  type PropsWithChildren,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  clearPersistedCryptoSessionForIdentity,
  persistableCryptoSessionContext,
  queueCryptoSessionPersistence,
  useLocalCryptoSessionPersistence,
} from "../crypto/localCryptoSessionPersistence";
import { useDatabase } from "../db/DatabaseProvider";
import { useOptionalEngineHost } from "../engine/EngineProvider";
import { resolveReadyEngineClientForIdentity } from "../engine/resolveReadyEngineClientForIdentity";
import { useAppHostConfig } from "../host/AppHostConfigProvider";
import { useLocalKeyringLock } from "../local-keyring/LocalKeyringLockProvider";
import { useTearleads } from "../sdk/TearleadsProvider";
import { useTearleadsStoreSnapshot } from "../sdk/useTearleadsSubscription";
import { clearPersistedAccountNamingForIdentity } from "./accountNamingPersistence";
import {
  type GenerateKeyOptions,
  useGenerateKey,
} from "./localIdentityGeneration";
import {
  useLocalIdentityPersistence,
  useLocalIdentityRestore,
  usePersistLocalIdentity,
  useRestoreKeyPackage,
} from "./localIdentityPersistence";
import type { LocalIdentitySummary } from "./localIdentityRegistry";
import { useRestoreSeedPhrase } from "./localIdentitySeedPhraseRestore";
import {
  useCreateLocalIdentity,
  useImportLocalIdentity,
  useSwitchLocalIdentity,
} from "./localIdentitySwitching";
import { NO_IDENTITY_KEYS } from "./noIdentityKeys";
import { useDestroyKey } from "./useDestroyKey";
import {
  type CompleteDevicePairingOptions,
  useDevicePairingAndRecoveryActions,
} from "./useDevicePairingAndRecoveryActions";

export type { CompleteDevicePairingOptions };

export interface IdentityContextValue {
  completeDevicePairing: (
    pairingId: string,
    signingFingerprint: string,
    options?: CompleteDevicePairingOptions,
  ) => Promise<FinishDevicePairingOutcome>;
  createIdentity: () => Promise<boolean>;
  encapsulationKeyPair: EncapsulationKeyPair | null;
  destroyKey: (signingFingerprint: string) => Promise<boolean>;
  generateKey: (options?: GenerateKeyOptions) => Promise<boolean>;
  /**
   * Whether the user has explicitly destroyed the identity this session. The
   * autopilot stops auto-generating once this is set, so "Destroy Key Pair"
   * actually leaves the app keyless instead of being immediately re-provisioned;
   * it resets on reload (a fresh boot auto-provisions again).
   */
  identityDestroyed: boolean;
  identityTransitionInFlight: boolean;
  localIdentities: readonly LocalIdentitySummary[];
  localIdentitySwitchingAvailable: boolean;
  /**
   * Whether the initial attempt to restore a persisted local identity has
   * settled. `false` until the first restore finishes (or there is nothing to
   * restore); consumers like the identity autopilot wait for this so they do
   * not generate a fresh identity over one that is still loading.
   */
  localIdentityRestoreSettled: boolean;
  localIdentityRestoredFingerprint: string | null;
  /** Flushes the current SDK session to encrypted local persistence. */
  persistSession: () => Promise<boolean>;
  recoverWithSeedPhrase: (
    seedPhrase: string,
    options?: RecoverWithSeedPhraseOptions,
  ) => Promise<RecoverWithSeedPhraseOutcome>;
  restoreSeedPhrase: (seedPhrase: string) => Promise<void>;
  rootIdentity: RootPublicIdentity | null;
  seedPhrase: string | null;
  signingFingerprint: string | null;
  signingKeyPair: SigningKeyPair | null;
  switchIdentity: (signingFingerprint: string) => Promise<boolean>;
}

const IdentityContext = createContext<IdentityContextValue | null>(null);

interface IdentityProviderActionsInput {
  readonly apiBaseUrl: string;
  readonly purgeIdentityDatabase: (signingFingerprint: string) => Promise<void>;
  /**
   * Close the current database ahead of a transition to a different one while
   * keeping a healthy physical worker alive under host reuse.
   */
  readonly clearDatabaseForIdentitySwitch: () => void;
  readonly ensureIdentityDatabaseReady: (
    signingFingerprint: string,
  ) => Promise<void>;
  readonly generationIdRef: MutableRefObject<number>;
  readonly generationInFlight: MutableRefObject<boolean>;
  readonly getEngineClient: (
    expectedSigningFingerprint?: string,
  ) => EngineClient | null;
  readonly identityKeys: EngineIdentityKeys;
  readonly localPersistence: ReturnType<typeof useLocalIdentityPersistence>;
  readonly localIdentityNamespace: string | null;
  readonly onIdentitiesChanged: (
    identities: readonly LocalIdentitySummary[],
  ) => void;
  readonly persistSessionBeforeIdentityTransition: () => Promise<void>;
  readonly rustEngineBacked?: boolean | undefined;
  readonly setTransitionInFlight: (inFlight: boolean) => void;
  readonly skipLegacyDatabaseBootstrap?: boolean | undefined;
  readonly tearleads: ReturnType<typeof useTearleads>;
  readonly transitionInFlightRef: MutableRefObject<boolean>;
}

function useLocalIdentitySwitcherActions(
  input: IdentityProviderActionsInput & {
    readonly generateKey: () => Promise<boolean>;
  },
) {
  const identityTransitionInput = {
    clearDatabase: input.clearDatabaseForIdentitySwitch,
    ensureIdentityDatabaseReady: input.ensureIdentityDatabaseReady,
    generationIdRef: input.generationIdRef,
    generationInFlight: input.generationInFlight,
    getEngineClient: input.getEngineClient,
    localPersistence: input.localPersistence,
    onIdentitiesChanged: input.onIdentitiesChanged,
    persistSessionBeforeIdentityTransition:
      input.persistSessionBeforeIdentityTransition,
    setTransitionInFlight: input.setTransitionInFlight,
    skipLegacyDatabaseBootstrap: input.skipLegacyDatabaseBootstrap,
    tearleads: input.tearleads,
    transitionInFlightRef: input.transitionInFlightRef,
  };
  const switchIdentity = useSwitchLocalIdentity(identityTransitionInput);
  const importIdentityPackage = useImportLocalIdentity({
    ...identityTransitionInput,
    identityKeys: input.identityKeys,
  });
  const createIdentity = useCreateLocalIdentity({
    clearDatabase: input.clearDatabaseForIdentitySwitch,
    generateKey: input.generateKey,
    generationInFlight: input.generationInFlight,
    persistSessionBeforeIdentityTransition:
      input.persistSessionBeforeIdentityTransition,
    setTransitionInFlight: input.setTransitionInFlight,
    switchIdentity,
    tearleads: input.tearleads,
    transitionInFlightRef: input.transitionInFlightRef,
  });
  return useMemo(
    () => ({ createIdentity, importIdentityPackage, switchIdentity }),
    [createIdentity, importIdentityPackage, switchIdentity],
  );
}

function clearPersistedIdentityArtifacts(
  namespace: string | null,
  signingFingerprint: string,
): void {
  clearPersistedCryptoSessionForIdentity({ namespace, signingFingerprint });
  clearPersistedAccountNamingForIdentity({ namespace, signingFingerprint });
}

function useIdentityProviderActions(input: IdentityProviderActionsInput) {
  const { localPersistence, onIdentitiesChanged, tearleads } = input;
  const persistLocalIdentity = usePersistLocalIdentity(
    localPersistence,
    onIdentitiesChanged,
    tearleads,
  );
  const generateKey = useGenerateKey({
    clearDatabase: input.clearDatabaseForIdentitySwitch,
    ensureIdentityDatabaseReady: input.ensureIdentityDatabaseReady,
    generationIdRef: input.generationIdRef,
    generationInFlight: input.generationInFlight,
    identityKeys: input.identityKeys,
    persistLocalIdentity,
    skipLegacyDatabaseBootstrap: input.skipLegacyDatabaseBootstrap,
    tearleads,
  });
  const { destroyKey, identityDestroyed } = useDestroyKey({
    generationIdRef: input.generationIdRef,
    generationInFlight: input.generationInFlight,
    localPersistence,
    onIdentitiesChanged,
    onIdentityRemoved: (signingFingerprint) =>
      clearPersistedIdentityArtifacts(
        input.localIdentityNamespace,
        signingFingerprint,
      ),
    purgeIdentityDatabase: input.purgeIdentityDatabase,
    setTransitionInFlight: input.setTransitionInFlight,
    tearleads,
    transitionInFlightRef: input.transitionInFlightRef,
  });
  const { createIdentity, importIdentityPackage, switchIdentity } =
    useLocalIdentitySwitcherActions({ ...input, generateKey });
  const restoreKeyPackage = useRestoreKeyPackage({ importIdentityPackage });
  const restoreSeedPhrase = useRestoreSeedPhrase({
    identityKeys: input.identityKeys,
    restoreKeyPackage,
  });
  const { completeDevicePairing, recoverWithSeedPhrase } =
    useDevicePairingAndRecoveryActions({
      apiBaseUrl: input.apiBaseUrl,
      clearDatabase: input.clearDatabaseForIdentitySwitch,
      ensureIdentityDatabaseReady: input.ensureIdentityDatabaseReady,
      generationIdRef: input.generationIdRef,
      generationInFlight: input.generationInFlight,
      getEngineClient: input.getEngineClient,
      identityKeys: input.identityKeys,
      localPersistence,
      onIdentitiesChanged,
      persistLocalIdentity,
      persistSessionBeforeIdentityTransition:
        input.persistSessionBeforeIdentityTransition,
      rustEngineBacked: input.rustEngineBacked,
      setTransitionInFlight: input.setTransitionInFlight,
      tearleads,
      transitionInFlightRef: input.transitionInFlightRef,
    });

  return useMemo(
    () => ({
      completeDevicePairing,
      createIdentity,
      destroyKey,
      generateKey,
      identityDestroyed,
      recoverWithSeedPhrase,
      restoreSeedPhrase,
      switchIdentity,
    }),
    [
      completeDevicePairing,
      createIdentity,
      destroyKey,
      generateKey,
      identityDestroyed,
      recoverWithSeedPhrase,
      restoreSeedPhrase,
      switchIdentity,
    ],
  );
}

function useIdentityContextValue(input: {
  readonly identityActions: ReturnType<typeof useIdentityProviderActions>;
  readonly identityTransitionInFlight: boolean;
  readonly localIdentities: readonly LocalIdentitySummary[];
  readonly localIdentityRestoreSettled: boolean;
  readonly localIdentityRestoredFingerprint: string | null;
  readonly localPersistence: ReturnType<typeof useLocalIdentityPersistence>;
  readonly persistSession: () => Promise<boolean>;
  readonly snapshot: IdentitySnapshot;
}): IdentityContextValue {
  const {
    identityActions,
    identityTransitionInFlight,
    localIdentities,
    localIdentityRestoreSettled,
    localIdentityRestoredFingerprint,
    localPersistence,
    persistSession,
    snapshot,
  } = input;
  return useMemo(
    () => ({
      completeDevicePairing: identityActions.completeDevicePairing,
      createIdentity: identityActions.createIdentity,
      encapsulationKeyPair: snapshot.encapsulationKeyPair,
      destroyKey: identityActions.destroyKey,
      generateKey: identityActions.generateKey,
      identityDestroyed: identityActions.identityDestroyed,
      identityTransitionInFlight,
      localIdentities,
      localIdentityRestoreSettled,
      localIdentityRestoredFingerprint,
      localIdentitySwitchingAvailable: localPersistence !== null,
      persistSession,
      recoverWithSeedPhrase: identityActions.recoverWithSeedPhrase,
      restoreSeedPhrase: identityActions.restoreSeedPhrase,
      rootIdentity: snapshot.rootIdentity,
      seedPhrase: snapshot.seedPhrase,
      signingFingerprint: snapshot.signingFingerprint,
      signingKeyPair: snapshot.signingKeyPair,
      switchIdentity: identityActions.switchIdentity,
    }),
    [
      identityActions,
      identityTransitionInFlight,
      localIdentities,
      localIdentityRestoreSettled,
      localIdentityRestoredFingerprint,
      localPersistence,
      persistSession,
      snapshot,
    ],
  );
}

function usePersistCurrentSession(input: {
  readonly localPersistence: ReturnType<
    typeof useLocalCryptoSessionPersistence
  >;
  readonly signingFingerprint: string | null;
  readonly tearleads: ReturnType<typeof useTearleads>;
}): () => Promise<boolean> {
  const {
    localPersistence,
    signingFingerprint: expectedFingerprint,
    tearleads,
  } = input;
  return useCallback(async () => {
    const signingFingerprint = tearleads.identity.signingFingerprint;
    if (
      !signingFingerprint ||
      signingFingerprint !== expectedFingerprint ||
      !localPersistence
    ) {
      return false;
    }
    while (tearleads.identity.signingFingerprint === signingFingerprint) {
      const sessionSnapshot = tearleads.session.snapshot;
      const persisted = await queueCryptoSessionPersistence({
        context: persistableCryptoSessionContext(
          sessionSnapshot,
          tearleads.session.userIdAcknowledged,
        ),
        localPersistence,
        signingFingerprint,
      });
      if (tearleads.session.snapshot === sessionSnapshot) {
        return persisted;
      }
    }
    return false;
  }, [expectedFingerprint, localPersistence, tearleads]);
}

function useEngineClientGetter() {
  const engineHost = useOptionalEngineHost();
  return useCallback(
    (expectedSigningFingerprint?: string): EngineClient | null =>
      resolveReadyEngineClientForIdentity(
        engineHost?.getHostSnapshot(),
        expectedSigningFingerprint,
      ),
    [engineHost],
  );
}

export function IdentityProvider({ children }: PropsWithChildren) {
  const hostConfig = useAppHostConfig();
  const getEngineClient = useEngineClientGetter();
  const {
    status: databaseStatus,
    rustEngineBacked,
    purgeIdentityDatabase,
    clearWorker: clearDatabaseForIdentitySwitch,
    ensureIdentityReady: ensureIdentityDatabaseReady,
  } = useDatabase();
  const tearleads = useTearleads();
  const localKeyringLock = useLocalKeyringLock();
  const generationInFlight = useRef(false);
  const generationIdRef = useRef(0);
  const transitionInFlightRef = useRef(false);
  const [identityTransitionInFlight, setIdentityTransitionInFlight] =
    useState(false);
  const snapshot = useTearleadsStoreSnapshot(tearleads.identity);
  const identityKeys = hostConfig.engineIdentityKeys ?? NO_IDENTITY_KEYS;
  const localPersistence = useLocalIdentityPersistence({
    checkPackage: identityKeys.checkPackage,
    createLocalKeyring: localKeyringLock.createLocalKeyring,
    namespace: localKeyringLock.isLocked
      ? null
      : (hostConfig.localIdentityNamespace ?? null),
  });
  const localSessionPersistence = useLocalCryptoSessionPersistence({
    createLocalKeyring: localKeyringLock.createLocalKeyring,
    namespace: localKeyringLock.isLocked
      ? null
      : (hostConfig.localIdentityNamespace ?? null),
    signingFingerprint: snapshot.signingFingerprint,
  });
  const persistCurrentSession = usePersistCurrentSession({
    localPersistence: localSessionPersistence,
    signingFingerprint: snapshot.signingFingerprint,
    tearleads,
  });
  const persistSessionBeforeIdentityTransition = useCallback(async () => {
    await persistCurrentSession();
  }, [persistCurrentSession]);
  const {
    identities: localIdentities,
    restoredFingerprint: localIdentityRestoredFingerprint,
    restoreSettled: localIdentityRestoreSettled,
    setIdentities,
  } = useLocalIdentityRestore({
    generationIdRef,
    generationInFlight,
    localPersistence,
    tearleads,
  });
  const identityActions = useIdentityProviderActions({
    apiBaseUrl: hostConfig.apiBaseUrl,
    purgeIdentityDatabase,
    clearDatabaseForIdentitySwitch,
    ensureIdentityDatabaseReady,
    generationIdRef,
    generationInFlight,
    getEngineClient,
    identityKeys,
    localPersistence,
    localIdentityNamespace: hostConfig.localIdentityNamespace ?? null,
    onIdentitiesChanged: setIdentities,
    persistSessionBeforeIdentityTransition,
    rustEngineBacked: Boolean(rustEngineBacked),
    setTransitionInFlight: setIdentityTransitionInFlight,
    skipLegacyDatabaseBootstrap:
      databaseStatus === "disabled" || Boolean(rustEngineBacked),
    tearleads,
    transitionInFlightRef,
  });

  const value = useIdentityContextValue({
    identityActions,
    identityTransitionInFlight,
    localIdentities,
    localIdentityRestoreSettled,
    localIdentityRestoredFingerprint,
    localPersistence,
    persistSession: persistCurrentSession,
    snapshot,
  });

  return (
    <IdentityContext.Provider value={value}>
      {children}
    </IdentityContext.Provider>
  );
}

export function useIdentity(): IdentityContextValue {
  const context = useContext(IdentityContext);
  if (!context) {
    throw new Error("useIdentity must be used within an IdentityProvider.");
  }

  return context;
}

/**
 * Returns the active identity's signing fingerprint (`string | null`) when
 * mounted under `IdentityProvider`, or `undefined` outside one.
 */
export function useOptionalIdentitySigningFingerprint():
  | string
  | null
  | undefined {
  const context = useContext(IdentityContext);
  return context ? context.signingFingerprint : undefined;
}

/**
 * Returns whether an identity transition (import/switch/create/recovery) is
 * currently in flight under `IdentityProvider`, or `false` outside one.
 */
export function useOptionalIdentityTransitionInFlight(): boolean {
  return useContext(IdentityContext)?.identityTransitionInFlight ?? false;
}
