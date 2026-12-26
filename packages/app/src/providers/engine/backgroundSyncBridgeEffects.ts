import { DOCUMENTS_APP_KIND, getRuntimePeerSeed } from "@tearleads/client-sdk";
import {
  buildSyncCredentialsPayload,
  credentialsUsesOpenRootIdentity,
  type LiveSyncSigner,
} from "@tearleads/client-sdk/engine-workflows";
import type { DatabasePersistenceMode } from "@tearleads/client-sdk/sqlite";
import { encodeSyncInstallCredentialsRequestProto } from "@tearleads/core/engine-wasm";
import { bytesToBase64 } from "@tearleads/encoding";
import type {
  BackgroundSyncController,
  BackgroundSyncProfile,
} from "../../host/BackgroundSyncController";
import { sqliteDbNameForSigningFingerprint } from "../db/sqliteDbName";
import type { LocalKeyringFactory } from "../local-keyring/localKeyringLockSupport";
import { peerSeedScopeForNamespace } from "./appRuntimeEngineEffects";
import { deriveKeysFromKeyring } from "./appRuntimeEngineKeys";
import {
  type BackgroundSyncBridgeEffect,
  type BackgroundSyncBridgeEvent,
  type BackgroundSyncBridgeState,
  transitionBackgroundSyncBridgeState,
} from "./backgroundSyncBridgeMachine";
import { scopeKeyForIdentity } from "./engineProviderTeardown";

export interface ReadyBackgroundSyncProfileInputs {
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
  readonly signer: Extract<LiveSyncSigner, { readonly mode: "enrolled" }>;
  readonly signingFingerprint: string;
  readonly userId: string;
}

export interface BackgroundSyncBridgeRunner {
  clearRetryBaseDelayMs: number;
  clearRetryTimer: ReturnType<typeof setTimeout> | null;
  controller: BackgroundSyncController | undefined;
  logError: (message: string | Error, cause?: unknown) => void;
  mounted: boolean;
  readonly peerSeedOwner: object;
  previousFingerprint: string | null | undefined;
  queue: Promise<void>;
  readyInputs: ReadyBackgroundSyncProfileInputs | null;
  state: BackgroundSyncBridgeState;
}

export function assembleReadyProfileInputs(params: {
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
}): ReadyBackgroundSyncProfileInputs | null {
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
    params.signer.mode !== "enrolled" ||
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

async function buildBackgroundSyncProfile(
  inputs: ReadyBackgroundSyncProfileInputs,
  peerSeedOwner: object,
): Promise<BackgroundSyncProfile> {
  // Never call `keyring.close()` here: `createLocalKeyring` returns a wrapper
  // over LocalKeyringLockProvider's shared cached keyring, and closing it
  // would tear down IndexedDB under concurrent callers. `deriveKeysFromKeyring`
  // disposes its individual key sessions cleanly.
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
    if (credentialsUsesOpenRootIdentity(credentials)) {
      throw new Error(
        "Headless background sync requires enrolled-device credentials without an open root identity.",
      );
    }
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
  }
}

export function cancelBackgroundSyncClearRetryTimer(
  runner: BackgroundSyncBridgeRunner,
): void {
  if (runner.clearRetryTimer !== null) {
    clearTimeout(runner.clearRetryTimer);
    runner.clearRetryTimer = null;
  }
}

function enqueueBridgeWork(
  runner: BackgroundSyncBridgeRunner,
  work: () => Promise<void>,
): void {
  runner.queue = runner.queue.then(work).catch(() => undefined);
}

function executeClearEffect(
  runner: BackgroundSyncBridgeRunner,
  controller: BackgroundSyncController,
  generation: number,
): void {
  enqueueBridgeWork(runner, async () => {
    if (!runner.mounted || runner.state.generation !== generation) {
      return;
    }
    try {
      await controller.clearProfile();
      if (runner.mounted) {
        dispatchBackgroundSyncBridgeEvent(runner, {
          generation,
          type: "clear-succeeded",
        });
      }
    } catch (error: unknown) {
      runner.logError("Failed to clear background sync profile", error);
      if (runner.mounted) {
        dispatchBackgroundSyncBridgeEvent(runner, {
          baseRetryDelayMs: runner.clearRetryBaseDelayMs,
          generation,
          type: "clear-failed",
        });
      }
    }
  });
}

function executePublishEffect(
  runner: BackgroundSyncBridgeRunner,
  controller: BackgroundSyncController,
  generation: number,
  publishKey: string,
): void {
  const capturedInputs = runner.readyInputs;
  if (!capturedInputs || capturedInputs.publishKey !== publishKey) {
    return;
  }
  // Derive keys and encode credentials outside the controller mutation queue so
  // a slow or hung keyring lookup can never delay an urgent `clearProfile()`,
  // while `publishProfile` and `clearProfile` still serialize strictly on
  // `runner.queue` so a later clear always wins over an in-flight publish.
  void buildBackgroundSyncProfile(capturedInputs, runner.peerSeedOwner).then(
    (profile) => {
      if (!runner.mounted || runner.state.generation !== generation) {
        return;
      }
      enqueueBridgeWork(runner, async () => {
        if (!runner.mounted || runner.state.generation !== generation) {
          return;
        }
        try {
          await controller.publishProfile(profile);
          if (runner.mounted) {
            dispatchBackgroundSyncBridgeEvent(runner, {
              generation,
              publishKey,
              type: "publish-succeeded",
            });
          }
        } catch (error: unknown) {
          runner.logError("Failed to publish background sync profile", error);
          if (runner.mounted) {
            dispatchBackgroundSyncBridgeEvent(runner, {
              generation,
              type: "publish-failed",
            });
          }
        }
      });
    },
    (error: unknown) => {
      if (!runner.mounted || runner.state.generation !== generation) {
        return;
      }
      runner.logError("Failed to build background sync profile", error);
      dispatchBackgroundSyncBridgeEvent(runner, {
        generation,
        type: "publish-failed",
      });
    },
  );
}

function runBridgeEffect(
  runner: BackgroundSyncBridgeRunner,
  effect: BackgroundSyncBridgeEffect,
): void {
  const controller = runner.controller;
  if (!controller || !runner.mounted) return;
  switch (effect.type) {
    case "schedule-clear-retry":
      cancelBackgroundSyncClearRetryTimer(runner);
      runner.clearRetryTimer = setTimeout(() => {
        runner.clearRetryTimer = null;
        if (!runner.mounted) return;
        dispatchBackgroundSyncBridgeEvent(runner, {
          generation: effect.generation,
          type: "clear-retry-due",
        });
      }, effect.delayMs);
      return;
    case "clear":
      executeClearEffect(runner, controller, effect.generation);
      return;
    case "publish":
      executePublishEffect(
        runner,
        controller,
        effect.generation,
        effect.publishKey,
      );
      return;
  }
}

export function dispatchBackgroundSyncBridgeEvent(
  runner: BackgroundSyncBridgeRunner,
  event: BackgroundSyncBridgeEvent,
): void {
  const { effects, state } = transitionBackgroundSyncBridgeState(
    runner.state,
    event,
  );
  if (state.status !== "clear-failed") {
    cancelBackgroundSyncClearRetryTimer(runner);
  }
  runner.state = state;
  for (const effect of effects) {
    runBridgeEffect(runner, effect);
  }
}
