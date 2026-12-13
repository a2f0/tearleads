import { DOCUMENTS_APP_KIND, type EngineClient } from "@tearleads/client-sdk";
import { type MutableRefObject, useEffect, useMemo, useRef } from "react";
import type { RuntimeSnapshot } from "../sdk/TearleadsProvider";
import {
  buildSyncCredentialsPayload,
  computeCredentialsFingerprint,
  resolveCanonicalApiOrigin,
  resolveEncryptionSecretKeys,
  resolveSignerDeviceId,
  resolveSignerMaterial,
  type SignerMaterial,
} from "./engineLiveSyncCredentials";
import {
  type EngineLiveSyncEffect,
  type EngineLiveSyncEvent,
  type EngineLiveSyncState,
  type EngineLiveSyncTarget,
  INITIAL_ENGINE_LIVE_SYNC_STATE,
  transitionEngineLiveSyncState,
} from "./engineLiveSyncMachine";

export { resolveCanonicalApiOrigin };

export interface UseEngineLiveSyncInput {
  readonly apiBaseUrl: string;
  readonly authToken: string | null;
  readonly crypto: RuntimeSnapshot["crypto"] | null;
  readonly enabled: boolean;
  readonly engineClient: EngineClient | null;
  readonly isAuthenticated: boolean;
  readonly logError: (message: string | Error, cause?: unknown) => void;
  readonly online: boolean;
  readonly organizationId: string | null;
  readonly signingFingerprint: string | null;
  readonly syncEnabled: boolean;
  readonly userId: string | null;
}

interface LiveSyncRunnerRefs {
  readonly activeClientRef: MutableRefObject<EngineClient | null>;
  readonly encryptionKeysRef: MutableRefObject<ReadonlyArray<Uint8Array>>;
  readonly logErrorRef: MutableRefObject<
    (message: string | Error, cause?: unknown) => void
  >;
  readonly mountedRef: MutableRefObject<boolean>;
  readonly queueRef: MutableRefObject<Promise<void>>;
  readonly signerRef: MutableRefObject<SignerMaterial | null>;
  readonly stateRef: MutableRefObject<EngineLiveSyncState>;
  readonly syncStartedClientRef: MutableRefObject<EngineClient | null>;
}

function isEngineTeardownError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.message === "EngineClient is closed." ||
    error.message === "EngineClient is deleting database."
  );
}

function logNonTeardownSyncError(
  refs: LiveSyncRunnerRefs,
  message: string,
  error: unknown,
): void {
  if (!isEngineTeardownError(error)) {
    refs.logErrorRef.current(message, error);
  }
}

function isRunnerActiveFor(
  refs: LiveSyncRunnerRefs,
  client: EngineClient,
  generation?: number,
): boolean {
  if (!refs.mountedRef.current || refs.activeClientRef.current !== client) {
    return false;
  }
  return (
    generation === undefined || refs.stateRef.current.generation === generation
  );
}

async function runStartEffect(
  client: EngineClient,
  effect: Extract<EngineLiveSyncEffect, { readonly type: "start" }>,
  refs: LiveSyncRunnerRefs,
  dispatchAndRun: (client: EngineClient, event: EngineLiveSyncEvent) => void,
): Promise<void> {
  refs.syncStartedClientRef.current = client;
  try {
    await client.dispatch({
      config: {
        apiOrigin: effect.target.apiOrigin,
        appKind: effect.target.appKind,
        deviceId: effect.target.deviceId,
        userId: effect.target.userId,
      },
      initialCrawl: true,
      method: "syncStart",
      session: {
        issuedAtMs: Date.now(),
        token: effect.target.authToken,
        userId: effect.target.userId,
      },
    });
    if (isRunnerActiveFor(refs, client)) {
      dispatchAndRun(client, {
        generation: effect.generation,
        type: "start-succeeded",
      });
    }
  } catch (error: unknown) {
    if (refs.syncStartedClientRef.current === client) {
      refs.syncStartedClientRef.current = null;
    }
    logNonTeardownSyncError(refs, "Failed to start Rust engine sync", error);
    if (isRunnerActiveFor(refs, client)) {
      dispatchAndRun(client, {
        generation: effect.generation,
        type: "start-failed",
      });
    }
  }
}

async function runInstallCredentialsEffect(
  client: EngineClient,
  effect: Extract<
    EngineLiveSyncEffect,
    { readonly type: "install-credentials" }
  >,
  refs: LiveSyncRunnerRefs,
  dispatchAndRun: (client: EngineClient, event: EngineLiveSyncEvent) => void,
): Promise<void> {
  const currentSigner = refs.signerRef.current;
  const credsFp = effect.target.credentialsFingerprint;
  if (
    !currentSigner ||
    currentSigner.deviceId !== effect.target.deviceId ||
    credsFp === null
  ) {
    return;
  }
  try {
    const credentials = await buildSyncCredentialsPayload({
      encryptionKeys: refs.encryptionKeysRef.current,
      organizationId: effect.target.organizationId,
      signer: currentSigner,
      userId: effect.target.userId,
    });
    if (!isRunnerActiveFor(refs, client, effect.generation)) {
      return;
    }
    await client.dispatch({ credentials, method: "syncInstallCredentials" });
  } catch (error: unknown) {
    logNonTeardownSyncError(
      refs,
      "Failed to install Rust engine sync credentials",
      error,
    );
    if (isRunnerActiveFor(refs, client)) {
      dispatchAndRun(client, {
        credentialsFingerprint: credsFp,
        generation: effect.generation,
        type: "credentials-install-failed",
      });
    }
  }
}

async function runLiveSyncEffect(
  client: EngineClient,
  effect: EngineLiveSyncEffect,
  refs: LiveSyncRunnerRefs,
  dispatchAndRun: (client: EngineClient, event: EngineLiveSyncEvent) => void,
): Promise<void> {
  const requiredGen = effect.type === "logout" ? undefined : effect.generation;
  if (!isRunnerActiveFor(refs, client, requiredGen)) {
    return;
  }
  switch (effect.type) {
    case "start":
      await runStartEffect(client, effect, refs, dispatchAndRun);
      return;
    case "set-session":
      try {
        await client.dispatch({
          method: "syncSetSession",
          session: {
            issuedAtMs: Date.now(),
            token: effect.target.authToken,
            userId: effect.target.userId,
          },
        });
      } catch (error: unknown) {
        logNonTeardownSyncError(
          refs,
          "Failed to update Rust engine sync session",
          error,
        );
      }
      return;
    case "install-credentials":
      await runInstallCredentialsEffect(client, effect, refs, dispatchAndRun);
      return;
    case "logout":
      if (refs.syncStartedClientRef.current !== client) return;
      refs.syncStartedClientRef.current = null;
      try {
        await client.dispatch({ method: "syncLogout" });
      } catch (error: unknown) {
        logNonTeardownSyncError(refs, "Failed to stop Rust engine sync", error);
      }
  }
}

function buildLiveSyncTarget(params: {
  readonly apiOrigin: string | null;
  readonly authToken: string | null;
  readonly credentialsFingerprint: string | null;
  readonly deviceId: string | null;
  readonly enabled: boolean;
  readonly engineClient: EngineClient | null;
  readonly isAuthenticated: boolean;
  readonly online: boolean;
  readonly organizationId: string | null;
  readonly syncEnabled: boolean;
  readonly userId: string | null;
}): EngineLiveSyncTarget | null {
  if (
    !params.enabled ||
    !params.engineClient ||
    !params.isAuthenticated ||
    !params.authToken ||
    !params.userId ||
    !params.organizationId ||
    !params.syncEnabled ||
    !params.online ||
    !params.apiOrigin ||
    !params.deviceId
  ) {
    return null;
  }
  return {
    apiOrigin: params.apiOrigin,
    appKind: DOCUMENTS_APP_KIND,
    authToken: params.authToken,
    credentialsFingerprint: params.credentialsFingerprint,
    deviceId: params.deviceId,
    organizationId: params.organizationId,
    userId: params.userId,
  };
}

function useDerivedLiveSyncInputs(input: UseEngineLiveSyncInput) {
  const { crypto, signingFingerprint, userId, organizationId } = input;
  const signer = useMemo(
    () => resolveSignerMaterial(crypto, signingFingerprint),
    [crypto, signingFingerprint],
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
    () => resolveSignerDeviceId(crypto, signingFingerprint),
    [crypto, signingFingerprint],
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
  const target = useMemo(
    () =>
      buildLiveSyncTarget({
        apiOrigin,
        authToken: input.authToken,
        credentialsFingerprint,
        deviceId,
        enabled: input.enabled,
        engineClient: input.engineClient,
        isAuthenticated: input.isAuthenticated,
        online: input.online,
        organizationId,
        syncEnabled: input.syncEnabled,
        userId,
      }),
    [
      apiOrigin,
      credentialsFingerprint,
      deviceId,
      input.authToken,
      input.enabled,
      input.engineClient,
      input.isAuthenticated,
      input.online,
      input.syncEnabled,
      organizationId,
      userId,
    ],
  );

  return { encryptionKeys, signer, target };
}

/**
 * Drives the Rust engine's live sync lifecycle (`syncStart`, `syncSetSession`,
 * `syncInstallCredentials`, `syncLogout`) and forwards `onSyncError` push
 * events to `logError` when running in `"rust-engine"` mode.
 */
export function useEngineLiveSync(input: UseEngineLiveSyncInput): void {
  const { enabled, engineClient, logError } = input;
  const { encryptionKeys, signer, target } = useDerivedLiveSyncInputs(input);

  const stateRef = useRef<EngineLiveSyncState>(INITIAL_ENGINE_LIVE_SYNC_STATE);
  const activeClientRef = useRef<EngineClient | null>(null);
  const syncStartedClientRef = useRef<EngineClient | null>(null);
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const mountedRef = useRef(true);
  const signerRef = useRef(signer);
  signerRef.current = signer;
  const encryptionKeysRef = useRef(encryptionKeys);
  encryptionKeysRef.current = encryptionKeys;
  const logErrorRef = useRef(logError);
  logErrorRef.current = logError;
  const runnerRefs = useMemo<LiveSyncRunnerRefs>(
    () => ({
      activeClientRef,
      encryptionKeysRef,
      logErrorRef,
      mountedRef,
      queueRef,
      signerRef,
      stateRef,
      syncStartedClientRef,
    }),
    [],
  );

  useEffect(() => {
    if (!enabled || !engineClient) return undefined;
    return engineClient.onSyncError((message) => {
      logErrorRef.current(`Rust engine sync error: ${message}`);
    });
  }, [enabled, engineClient]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      const client = activeClientRef.current;
      if (
        client &&
        syncStartedClientRef.current === client &&
        stateRef.current.status !== "stopped"
      ) {
        syncStartedClientRef.current = null;
        stateRef.current = {
          generation: stateRef.current.generation + 1,
          status: "stopped",
        };
        void client.dispatch({ method: "syncLogout" }).catch(() => undefined);
      }
    };
  }, []);

  useEffect(() => {
    const dispatchAndRun = (
      client: EngineClient,
      event: EngineLiveSyncEvent,
    ): void => {
      const next = transitionEngineLiveSyncState(stateRef.current, event);
      stateRef.current = next.state;
      for (const effect of next.effects) {
        const op = queueRef.current.then(() =>
          runLiveSyncEffect(client, effect, runnerRefs, dispatchAndRun),
        );
        queueRef.current = op.then(
          () => undefined,
          () => undefined,
        );
      }
    };

    if (activeClientRef.current !== engineClient) {
      activeClientRef.current = engineClient;
      syncStartedClientRef.current = null;
      stateRef.current = transitionEngineLiveSyncState(stateRef.current, {
        type: "client-changed",
      }).state;
    }
    if (engineClient) {
      dispatchAndRun(engineClient, { target, type: "inputs-changed" });
    }
  }, [engineClient, runnerRefs, target]);
}
