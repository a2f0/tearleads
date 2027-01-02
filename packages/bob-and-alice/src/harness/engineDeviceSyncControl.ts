import {
  DOCUMENTS_APP_KIND,
  type EngineClient,
  type EngineWasmSyncStatus,
  type Tearleads,
} from "@tearleads/client-sdk";
import {
  buildSyncCredentialsPayload,
  captureOpenRootIdentityBinding,
  computeCredentialsFingerprint,
  credentialsUsesOpenRootIdentity,
  resolveCanonicalApiOrigin,
  resolveEncryptionSecretKeys,
  resolveLiveSyncCallerKeys,
  resolveLiveSyncSigner,
  resolveSignerDeviceId,
  runDirectWithOptionalEngineRootIdentity,
  runEngineSyncStart,
} from "@tearleads/client-sdk/engine-workflows";

interface InstalledSyncState {
  credsKey: string;
  sessionToken: string;
  startKey: string;
}

const syncControlQueueByClient = new WeakMap<EngineClient, Promise<void>>();
const installedSyncStateByClient = new WeakMap<
  EngineClient,
  InstalledSyncState
>();
export const shellByClient = new WeakMap<EngineClient, Tearleads>();

function enqueueSyncControl(
  engine: EngineClient,
  work: () => Promise<void>,
): Promise<void> {
  const prev = syncControlQueueByClient.get(engine) ?? Promise.resolve();
  const next = prev.then(work, work);
  const settled = next.then(
    () => undefined,
    () => undefined,
  );
  syncControlQueueByClient.set(engine, settled);
  return next;
}

export function flushEngineSyncControl(engine: EngineClient): Promise<void> {
  return syncControlQueueByClient.get(engine) ?? Promise.resolve();
}

export function setEngineSyncOnline(
  engine: EngineClient,
  online: boolean,
): Promise<void> {
  return enqueueSyncControl(engine, async () => {
    await engine
      .dispatch({ method: "syncSetOnline", online })
      .catch(() => undefined);
  });
}

async function resolveSyncSigner(
  engine: EngineClient,
  shell: Tearleads,
  trustDomain: string,
  userId: string,
) {
  const enrolledRes = await engine
    .dispatch({
      identityTrustDomain: trustDomain,
      method: "getDeviceEnrollment",
      userId,
    })
    .catch(() => null);
  const enrollment =
    enrolledRes?.kind === "deviceEnrollment" ? enrolledRes.enrollment : null;
  const { crypto } = shell.runtime.input();
  const signer = resolveLiveSyncSigner(
    enrollment,
    crypto,
    shell.identity.signingFingerprint,
  );
  const deviceId =
    signer?.deviceId ??
    resolveSignerDeviceId(crypto, shell.identity.signingFingerprint) ??
    "pre-auth-device";
  return { crypto, deviceId, signer };
}

async function ensureSyncStartedOrSessionUpdated(input: {
  readonly authToken: string;
  readonly deviceId: string;
  readonly engine: EngineClient;
  readonly prev: InstalledSyncState | undefined;
  readonly startKey: string;
  readonly trustDomain: string;
  readonly userId: string;
}): Promise<boolean> {
  const { authToken, deviceId, engine, prev, startKey, trustDomain, userId } =
    input;
  const statusRes = await engine
    .dispatch({ method: "syncStatus" })
    .catch(() => null);
  const isActive =
    statusRes?.kind === "syncStatus" &&
    statusRes.status.lifecycle === "active" &&
    statusRes.status.authenticated;
  const needsStart = !isActive || prev?.startKey !== startKey;
  if (needsStart) {
    await runEngineSyncStart(engine, async () => {
      await engine.dispatch({
        config: {
          apiOrigin: trustDomain,
          appKind: DOCUMENTS_APP_KIND,
          deviceId,
          userId,
        },
        initialCrawl: false,
        method: "syncStart",
        session: { issuedAtMs: Date.now(), token: authToken, userId },
      });
    });
  } else if (prev.sessionToken !== authToken) {
    await engine.dispatch({
      method: "syncSetSession",
      session: { issuedAtMs: Date.now(), token: authToken, userId },
    });
  }
  return needsStart;
}

async function applyLiveSyncCredentials(
  engine: EngineClient,
  shell: Tearleads,
  origin: string,
): Promise<void> {
  const session = shell.session.snapshot;
  const online = isSyncOnline(shell);
  if (!session.isAuthenticated || !session.userId || !session.authToken) {
    installedSyncStateByClient.delete(engine);
    await engine
      .dispatch({ method: "syncSetOnline", online })
      .catch(() => undefined);
    return;
  }
  const trustDomain = resolveCanonicalApiOrigin(origin) ?? origin;
  const { authToken, userId } = session;
  const { crypto, deviceId, signer } = await resolveSyncSigner(
    engine,
    shell,
    trustDomain,
    userId,
  );
  const startKey = `${trustDomain}|${userId}|${deviceId}`;
  const prev = installedSyncStateByClient.get(engine);
  const needsStart = await ensureSyncStartedOrSessionUpdated({
    authToken,
    deviceId,
    engine,
    prev,
    startKey,
    trustDomain,
    userId,
  });
  const organizationId =
    session.organizationId ?? session.defaultOrganizationId;
  const openRoot = captureOpenRootIdentityBinding(shell);
  const encryptionKeys = resolveEncryptionSecretKeys(crypto);
  const callerKeys = resolveLiveSyncCallerKeys(
    crypto,
    openRoot.identity.signingFingerprint,
  );
  const credsKey =
    organizationId && signer
      ? (computeCredentialsFingerprint({
          encryptionKeys,
          openRootSigningFingerprint: callerKeys.openRootSigningFingerprint,
          organizationId,
          signer,
          userId,
        }) ?? "")
      : "";
  if (organizationId && signer && (needsStart || prev?.credsKey !== credsKey)) {
    const creds = await buildSyncCredentialsPayload({
      encryptionKeys: callerKeys.extraEncryptionKeys,
      openRootSigningFingerprint: callerKeys.openRootSigningFingerprint,
      organizationId,
      signer,
      userId,
    });
    await runDirectWithOptionalEngineRootIdentity(
      engine,
      openRoot,
      credentialsUsesOpenRootIdentity(creds),
      async () => {
        await engine.dispatch({
          credentials: creds,
          method: "syncInstallCredentials",
        });
      },
    );
  }
  installedSyncStateByClient.set(engine, {
    credsKey,
    sessionToken: authToken,
    startKey,
  });
  await engine.dispatch({ method: "syncSetOnline", online });
}

export function syncLiveEngineCredentials(
  engine: EngineClient,
  shell: Tearleads,
  origin: string,
): Promise<void> {
  return enqueueSyncControl(engine, () =>
    applyLiveSyncCredentials(engine, shell, origin),
  );
}

function isSyncStatusQuiet(status: EngineWasmSyncStatus): boolean {
  return (
    status.pendingHttpRequestId === null &&
    status.sessionStanding !== "renewing" &&
    status.pendingDocumentSyncs.length === 0 &&
    status.pendingAttachmentSyncs.length === 0 &&
    status.rootRefreshInProgress !== true
  );
}

function isSyncOnline({ network, session }: Tearleads): boolean {
  return network.online && session.syncEnabled;
}

/**
 * Waits for two polls in a row that find the engine quiet. False means the
 * time ran out; an engine that no longer reports has nothing to wait for. One
 * without a network only has to end its requests: what it has queued waits until
 * the device is back.
 */
async function waitForQuietPolls(
  engine: EngineClient,
  timeoutMs: number,
  isQuiet: (status: EngineWasmSyncStatus) => boolean,
  beforePoll?: () => Promise<void>,
): Promise<boolean> {
  await flushEngineSyncControl(engine);
  const deadline = Date.now() + timeoutMs;
  let consecutiveQuiet = 0;
  while (Date.now() < deadline) {
    await beforePoll?.();
    const res = await engine
      .dispatch({ method: "syncStatus" })
      .catch(() => null);
    if (res?.kind !== "syncStatus") {
      return true;
    }
    const { status } = res;
    const shell = shellByClient.get(engine);
    const hasEnded =
      shell && !isSyncOnline(shell)
        ? status.pendingHttpRequestId === null &&
          !status.activeHttpRequestIds?.length
        : isQuiet(status);
    consecutiveQuiet = hasEnded ? consecutiveQuiet + 1 : 0;
    if (consecutiveQuiet >= 2) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return false;
}

export function waitForDiscoveryQuiet(
  engine: EngineClient,
  timeoutMs = 15_000,
): Promise<boolean> {
  return waitForQuietPolls(
    engine,
    timeoutMs,
    (status) =>
      status.pendingDocumentSyncs.length === 0 &&
      status.discoveryHttpInFlight !== true &&
      status.rootRefreshInProgress !== true,
  );
}

export function waitForEngineIdle(
  engine: EngineClient,
  timeoutMs = 20_000,
): Promise<boolean> {
  return waitForQuietPolls(engine, timeoutMs, isSyncStatusQuiet, () =>
    flushEngineSyncControl(engine),
  );
}
