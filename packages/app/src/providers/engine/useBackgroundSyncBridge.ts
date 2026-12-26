import {
  DOCUMENTS_APP_KIND,
  type EngineClient,
  getRuntimePeerSeed,
} from "@tearleads/client-sdk";
import {
  buildSyncCredentialsPayload,
  computeCredentialsFingerprint,
  type LiveSyncSigner,
  resolveCanonicalApiOrigin,
  resolveEncryptionSecretKeys,
  resolveLiveSyncSigner,
  resolveSignerDeviceId,
} from "@tearleads/client-sdk/engine-workflows";
import type { DatabasePersistenceMode } from "@tearleads/client-sdk/sqlite";
import { encodeSyncInstallCredentialsRequestProto } from "@tearleads/core/engine-wasm";
import { bytesToBase64 } from "@tearleads/encoding";
import { useEffect, useMemo, useRef } from "react";
import type {
  BackgroundSyncController,
  BackgroundSyncProfile,
} from "../../host/BackgroundSyncController";
import { deriveBackgroundSyncState } from "../../host/BackgroundSyncState";
import { sqliteDbNameForSigningFingerprint } from "../db/sqliteDbName";
import type { LocalKeyringFactory } from "../local-keyring/localKeyringLockSupport";
import type { RuntimeSnapshot } from "../sdk/TearleadsProvider";
import { useTearleadsExternalValue } from "../sdk/useTearleadsSubscription";
import { peerSeedScopeForNamespace } from "./appRuntimeEngineEffects";
import { deriveKeysFromKeyring } from "./appRuntimeEngineKeys";
import { scopeKeyForIdentity } from "./engineProviderTeardown";
import { useEngineDeviceEnrollment } from "./useEngineDeviceEnrollment";
import { subscribeEngineSliceUpdates } from "./useEngineSlice";

const NOOP_SUBSCRIBE = () => () => undefined;
const FALSE_SNAPSHOT = () => false;

export interface UseBackgroundSyncBridgeInput {
  readonly apiBaseUrl: string;
  readonly authToken: string | null;
  readonly controller: BackgroundSyncController | undefined;
  readonly createLocalKeyring: LocalKeyringFactory | undefined;
  readonly crypto: RuntimeSnapshot["crypto"] | null;
  readonly engineClient: EngineClient | null;
  readonly isAuthenticated: boolean;
  readonly isLocked: boolean;
  readonly localIdentityNamespace: string | null;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly organizationId: string | null;
  readonly persistence: DatabasePersistenceMode;
  readonly pinCodeEnabled: boolean;
  readonly runtimeReady: boolean;
  readonly sessionRestoreSettled: boolean;
  readonly signingFingerprint: string | null;
  readonly syncEnabled: boolean;
  readonly userId: string | null;
}

interface ReadyProfileInputs {
  readonly apiOrigin: string;
  readonly authToken: string;
  readonly blobNamespace: string;
  readonly createLocalKeyring: LocalKeyringFactory;
  readonly credentialsFingerprint: string;
  readonly dbName: string;
  readonly deviceId: string;
  readonly encryptionKeys: ReadonlyArray<Uint8Array>;
  readonly localIdentityNamespace: string | null;
  readonly organizationId: string;
  readonly publishKey: string;
  readonly scopeKey: string;
  readonly signer: LiveSyncSigner;
  readonly signingFingerprint: string;
  readonly userId: string;
}

async function buildBackgroundSyncProfile(
  inputs: ReadyProfileInputs,
  peerSeedOwner: object,
): Promise<BackgroundSyncProfile> {
  const keyring = inputs.createLocalKeyring();
  let blobKey: Uint8Array | null = null;
  let encodedCredentials: Uint8Array | null = null;
  try {
    const [keys, runtimePeerSeed, credentials] = await Promise.all([
      deriveKeysFromKeyring(keyring, inputs.scopeKey),
      getRuntimePeerSeed(
        peerSeedScopeForNamespace(inputs.localIdentityNamespace),
        peerSeedOwner,
      ),
      buildSyncCredentialsPayload({
        encryptionKeys: inputs.encryptionKeys,
        organizationId: inputs.organizationId,
        signer: inputs.signer,
        userId: inputs.userId,
      }),
    ]);
    blobKey = keys.blobKey;
    encodedCredentials = encodeSyncInstallCredentialsRequestProto(
      credentials,
      runtimePeerSeed,
    );
    return {
      apiOrigin: inputs.apiOrigin,
      appKind: DOCUMENTS_APP_KIND,
      authToken: inputs.authToken,
      blobKeyBase64: bytesToBase64(blobKey),
      blobNamespace: inputs.blobNamespace,
      credentialsProtoBase64: bytesToBase64(encodedCredentials),
      dbName: inputs.dbName,
      deviceId: inputs.deviceId,
      issuedAtMs: Date.now(),
      signingFingerprint: inputs.signingFingerprint,
      sqliteKey: keys.key,
      userId: inputs.userId,
    };
  } finally {
    blobKey?.fill(0);
    encodedCredentials?.fill(0);
    try {
      keyring.close?.();
    } catch {
      // Best-effort cleanup of the ephemeral profile-derivation keyring.
    }
  }
}

function usePendingWriteCountReporter(input: {
  readonly active: boolean;
  readonly controller: BackgroundSyncController | undefined;
  readonly engineClient: EngineClient | null;
}): void {
  const { active, controller, engineClient } = input;
  useEffect(() => {
    if (!controller) return undefined;
    if (!active || !engineClient) {
      controller.setPendingWriteCount(0);
      return undefined;
    }
    let cancelled = false;
    let readSeq = 0;
    const refresh = () => {
      const seq = ++readSeq;
      void engineClient
        .dispatch({ method: "listPendingWrites" })
        .then((response) => {
          if (cancelled || seq !== readSeq) return;
          if (response.kind === "pendingWrites") {
            controller.setPendingWriteCount(response.result.totalCount);
          }
        })
        .catch(() => {
          // Transient queue reads never alter the sealed background profile.
        });
    };
    refresh();
    const unsubscribe = subscribeEngineSliceUpdates(
      engineClient,
      "sync-queues",
      refresh,
    );
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [active, controller, engineClient]);
}

function assembleReadyProfileInputs(params: {
  readonly apiOrigin: string | null;
  readonly authToken: string | null;
  readonly createLocalKeyring: LocalKeyringFactory | undefined;
  readonly credentialsFingerprint: string | null;
  readonly deviceId: string | null;
  readonly enabled: boolean;
  readonly encryptionKeys: ReadonlyArray<Uint8Array>;
  readonly enrollmentLoaded: boolean;
  readonly isAuthenticated: boolean;
  readonly localIdentityNamespace: string | null;
  readonly organizationId: string | null;
  readonly persistence: DatabasePersistenceMode;
  readonly runtimeReady: boolean;
  readonly signer: LiveSyncSigner | null;
  readonly signingFingerprint: string | null;
  readonly syncEnabled: boolean;
  readonly userId: string | null;
}): ReadyProfileInputs | null {
  if (
    !params.enabled ||
    !params.runtimeReady ||
    params.persistence !== "opfs-sahpool" ||
    !params.isAuthenticated ||
    !params.syncEnabled ||
    !params.apiOrigin ||
    !params.authToken ||
    !params.userId ||
    !params.organizationId ||
    !params.signingFingerprint ||
    !params.enrollmentLoaded ||
    !params.signer ||
    !params.deviceId ||
    !params.credentialsFingerprint ||
    !params.createLocalKeyring
  ) {
    return null;
  }
  const dbName = sqliteDbNameForSigningFingerprint(params.signingFingerprint);
  const scopeKey = scopeKeyForIdentity(
    params.localIdentityNamespace,
    params.signingFingerprint,
  );
  const publishKey = JSON.stringify([
    params.apiOrigin,
    dbName,
    scopeKey,
    params.userId,
    params.deviceId,
    params.organizationId,
    params.signingFingerprint,
    params.credentialsFingerprint,
    params.authToken,
  ]);
  return {
    apiOrigin: params.apiOrigin,
    authToken: params.authToken,
    blobNamespace: scopeKey,
    createLocalKeyring: params.createLocalKeyring,
    credentialsFingerprint: params.credentialsFingerprint,
    dbName,
    deviceId: params.deviceId,
    encryptionKeys: params.encryptionKeys,
    localIdentityNamespace: params.localIdentityNamespace,
    organizationId: params.organizationId,
    publishKey,
    scopeKey,
    signer: params.signer,
    signingFingerprint: params.signingFingerprint,
    userId: params.userId,
  };
}

function useEnrolledSignerAndKeys(
  input: UseBackgroundSyncBridgeInput,
  enabled: boolean,
) {
  const { crypto, organizationId, signingFingerprint, userId } = input;
  const enrollmentCheckEnabled = Boolean(
    enabled &&
      input.runtimeReady &&
      input.engineClient &&
      input.isAuthenticated &&
      userId,
  );
  const { enrollment, loaded: enrollmentLoaded } = useEngineDeviceEnrollment({
    apiBaseUrl: input.apiBaseUrl,
    enabled: enrollmentCheckEnabled,
    engineClient: input.engineClient,
    userId,
  });
  const enrolledDevice = enrollment?.status === "enrolled" ? enrollment : null;
  const signer = useMemo<LiveSyncSigner | null>(
    () => resolveLiveSyncSigner(enrollment, crypto, signingFingerprint),
    [crypto, enrollment, signingFingerprint],
  );
  const encryptionKeys = useMemo(
    () => resolveEncryptionSecretKeys(crypto),
    [crypto],
  );
  const apiOrigin = useMemo(
    () => resolveCanonicalApiOrigin(input.apiBaseUrl),
    [input.apiBaseUrl],
  );
  const deviceId = useMemo(
    () =>
      enrolledDevice?.deviceId ??
      resolveSignerDeviceId(crypto, signingFingerprint),
    [crypto, enrolledDevice?.deviceId, signingFingerprint],
  );
  const credentialsFingerprint = useMemo(
    () =>
      userId && organizationId
        ? computeCredentialsFingerprint({
            encryptionKeys,
            organizationId,
            signer,
            userId,
          })
        : null,
    [encryptionKeys, organizationId, signer, userId],
  );
  return {
    apiOrigin,
    credentialsFingerprint,
    deviceId,
    encryptionKeys,
    enrollmentLoaded,
    signer,
  };
}

function useDerivedProfileInputs(
  input: UseBackgroundSyncBridgeInput,
  enabled: boolean,
): ReadyProfileInputs | null {
  const derived = useEnrolledSignerAndKeys(input, enabled);
  return useMemo(
    () =>
      assembleReadyProfileInputs({
        ...derived,
        authToken: input.authToken,
        createLocalKeyring: input.createLocalKeyring,
        enabled,
        isAuthenticated: input.isAuthenticated,
        localIdentityNamespace: input.localIdentityNamespace,
        organizationId: input.organizationId,
        persistence: input.persistence,
        runtimeReady: input.runtimeReady,
        signingFingerprint: input.signingFingerprint,
        syncEnabled: input.syncEnabled,
        userId: input.userId,
      }),
    [
      derived,
      enabled,
      input.authToken,
      input.createLocalKeyring,
      input.isAuthenticated,
      input.localIdentityNamespace,
      input.organizationId,
      input.persistence,
      input.runtimeReady,
      input.signingFingerprint,
      input.syncEnabled,
      input.userId,
    ],
  );
}

interface BridgePublishRefs {
  cleared: boolean;
  lastPublishedKey: string | null;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly peerSeedOwner: object;
  previousFingerprint: string | null | undefined;
  publishSeq: number;
}

function clearProfileIfNeeded(
  controller: BackgroundSyncController,
  refs: BridgePublishRefs,
  force: boolean,
): void {
  refs.publishSeq += 1;
  refs.lastPublishedKey = null;
  if (!refs.cleared || force) {
    refs.cleared = true;
    void controller.clearProfile().catch((error: unknown) => {
      refs.logError("Failed to clear background sync profile", error);
    });
  }
}

function startProfilePublish(
  controller: BackgroundSyncController,
  readyInputs: ReadyProfileInputs,
  refs: BridgePublishRefs,
): () => void {
  const seq = ++refs.publishSeq;
  let cancelled = false;
  void buildBackgroundSyncProfile(readyInputs, refs.peerSeedOwner)
    .then(async (profile) => {
      if (cancelled || refs.publishSeq !== seq) {
        return;
      }
      refs.cleared = false;
      await controller.publishProfile(profile);
      if (!cancelled && refs.publishSeq === seq) {
        refs.lastPublishedKey = readyInputs.publishKey;
      }
    })
    .catch((error: unknown) => {
      if (!cancelled && refs.publishSeq === seq) {
        refs.logError("Failed to publish background sync profile", error);
      }
    });
  return () => {
    cancelled = true;
  };
}

/**
 * Synchronizes the native {@link BackgroundSyncController} with user opt-in,
 * PIN-lock state, identity/auth changes, and pending outgoing write counts.
 *
 * Strictly enforces zero E2EE weakening: disables and clears sealed profiles
 * whenever background sync is off, PIN lock is active, the vault is locked,
 * sync is disabled, the identity switches, or the user signs out.
 */
export function useBackgroundSyncBridge(
  input: UseBackgroundSyncBridgeInput,
): void {
  const { controller } = input;
  const userEnabled = useTearleadsExternalValue(
    controller?.subscribe ?? NOOP_SUBSCRIBE,
    controller?.isEnabled ?? FALSE_SNAPSHOT,
  );
  const state = deriveBackgroundSyncState({
    pinCodeEnabled: input.pinCodeEnabled,
    userEnabled,
  });
  const canRun =
    controller !== undefined && state.status === "enabled" && !input.isLocked;
  const readyInputs = useDerivedProfileInputs(input, canRun);

  const logErrorRef = useRef(input.logError);
  logErrorRef.current = input.logError;
  const refsRef = useRef<BridgePublishRefs>({
    cleared: false,
    lastPublishedKey: null,
    logError: (msg, cause) => logErrorRef.current(msg, cause),
    peerSeedOwner: {},
    previousFingerprint: undefined,
    publishSeq: 0,
  });

  usePendingWriteCountReporter({
    active: Boolean(
      canRun &&
        input.runtimeReady &&
        input.isAuthenticated &&
        input.syncEnabled,
    ),
    controller,
    engineClient: input.engineClient,
  });

  useEffect(() => {
    if (!controller) return undefined;
    const refs = refsRef.current;
    const prevFp = refs.previousFingerprint;
    refs.previousFingerprint = input.signingFingerprint;
    const identitySwitched =
      prevFp !== undefined &&
      prevFp !== null &&
      prevFp !== input.signingFingerprint;

    const mustClear =
      identitySwitched ||
      !canRun ||
      !input.syncEnabled ||
      (input.sessionRestoreSettled &&
        (!input.isAuthenticated || input.signingFingerprint === null));

    if (mustClear) {
      clearProfileIfNeeded(controller, refs, identitySwitched);
      if (!canRun || !input.syncEnabled || !readyInputs) {
        return undefined;
      }
    }

    if (!readyInputs || refs.lastPublishedKey === readyInputs.publishKey) {
      return undefined;
    }
    return startProfilePublish(controller, readyInputs, refs);
  }, [
    canRun,
    controller,
    input.isAuthenticated,
    input.sessionRestoreSettled,
    input.signingFingerprint,
    input.syncEnabled,
    readyInputs,
  ]);
}
