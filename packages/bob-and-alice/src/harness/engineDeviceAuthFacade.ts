import type {
  Session,
  SessionContext,
  Tearleads,
  UserDevices,
} from "@tearleads/client-sdk";
import {
  approveEngineDevicePairing,
  bootstrapEngineLocalRootContainer,
  cancelEngineDevicePairing,
  createOrganizationViaEngine,
  EngineRemoteWorkflowError,
  ensureAuthenticatedEngineSyncSession,
  ensureUnauthenticatedEngineSyncActive,
  finishEngineDevicePairing,
  flushEnginePersonalOrgRotation,
  inspectEngineDevicePairing,
  listEngineDevices,
  listEngineSessions,
  loginViaEngine,
  logoutRemoteViaEngine,
  pollEngineDevicePairing,
  readEngineBoundUserId,
  recoverEnginePurgedOrganization,
  recoverEngineWithSeedPhrase,
  registerViaEngine,
  removeEngineDevice,
  renameEngineDevice,
  revokeEngineSession,
  startEngineDevicePairing,
  updateEngineDeviceDescriptor,
} from "@tearleads/client-sdk/engine-workflows";
import { readEnrolledDeviceCryptoFromDb } from "./engineDeviceDb";
import {
  setEngineSyncOnline,
  syncLiveEngineCredentials,
  waitForEngineIdle,
} from "./engineDeviceSyncControl";
import type { EngineAuthFacadeDeps } from "./engineDeviceTypes";

export {
  createEngineRuntimeFacade,
  createEngineTwoFactorFacade,
  createEngineUserIdentitiesFacade,
} from "./engineDeviceSecondaryFacades";
export type { EngineAuthFacadeDeps } from "./engineDeviceTypes";

function createSyncAfterAuth(deps: EngineAuthFacadeDeps): () => Promise<void> {
  const { engine, origin, shell, storage } = deps;
  let personalRotationInFlight = false;
  return async () => {
    await syncLiveEngineCredentials(engine, shell, origin, storage);
    const userId = shell.session.userId;
    if (
      personalRotationInFlight ||
      !userId ||
      !shell.session.isAuthenticated ||
      !shell.network.online ||
      !shell.session.syncEnabled
    ) {
      return;
    }
    const dbCrypto = readEnrolledDeviceCryptoFromDb(
      storage.sql,
      userId,
      origin,
    );
    if (dbCrypto.userEncryptionSecretKeys.length <= 1) return;
    personalRotationInFlight = true;
    void (async () => {
      try {
        await waitForEngineIdle(engine, 10_000).catch(() => undefined);
        await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
        await flushEnginePersonalOrgRotation(engine, shell, {
          apiBaseUrl: origin,
        });
      } catch {
        // Best-effort background rotation after sign-in.
      } finally {
        personalRotationInFlight = false;
      }
    })();
  };
}

function createSessionAuthActions(
  deps: EngineAuthFacadeDeps,
  syncAfterAuth: () => Promise<void>,
) {
  const { engine, origin, shell } = deps;
  return {
    async createOrganization(
      options?: Parameters<Session["createOrganization"]>[0],
    ) {
      try {
        const result = await createOrganizationViaEngine(
          engine,
          shell,
          origin,
          { ...options, systemContainers: [] },
        );
        await syncAfterAuth();
        return result;
      } catch (error: unknown) {
        if (error instanceof EngineRemoteWorkflowError) return null;
        throw error;
      }
    },
    destroySession(sessionId: string) {
      return revokeEngineSession(engine, sessionId, origin, shell);
    },
    listSessions() {
      return listEngineSessions(engine, origin, shell);
    },
    async login(
      challengeHex?: string,
      twoFactor?: Parameters<Session["login"]>[1],
    ) {
      const ok = await loginViaEngine(engine, shell, origin, {
        challengeHex,
        twoFactor,
      });
      if (ok) await syncAfterAuth();
      return ok;
    },
    logout() {
      shell.session.logout();
      void engine.dispatch({ method: "syncLogout" }).catch(() => undefined);
    },
    logoutRemote(onLocalLogout?: Parameters<Session["logoutRemote"]>[0]) {
      return logoutRemoteViaEngine(
        engine,
        shell,
        onLocalLogout
          ? async (current) => {
              await onLocalLogout(current);
            }
          : undefined,
        undefined,
        origin,
      );
    },
    async recoverPurgedOrganization(
      organizationId: string,
      options?: Parameters<Session["recoverPurgedOrganization"]>[1],
    ) {
      const result = await recoverEnginePurgedOrganization({
        apiBaseUrl: origin,
        client: engine,
        organizationId,
        organizationProfileName: options?.organizationProfileName,
        tearleads: shell,
      });
      await syncAfterAuth();
      return result;
    },
    async registerIdentity(input: Parameters<Session["registerIdentity"]>[0]) {
      const outcome = await registerViaEngine(engine, shell, origin, {
        ...input,
        systemContainers: [],
      });
      if (!outcome) return null;
      if ("status" in outcome) {
        return outcome.status === "identity-already-bound" ? outcome : null;
      }
      const { containerId, organizationId, userId } = shell.session;
      if (!containerId || !organizationId || !userId) return null;
      return {
        challenge: outcome.challenge,
        containerId,
        organizationId,
        userId,
      };
    },
  };
}

function createSessionGetters(shell: Tearleads) {
  return {
    get authToken() {
      return shell.session.authToken;
    },
    get containerId() {
      return shell.session.containerId;
    },
    get defaultOrganizationId() {
      return shell.session.defaultOrganizationId;
    },
    get deviceSignInRemoved() {
      return shell.session.deviceSignInRemoved;
    },
    get isAuthenticated() {
      return shell.session.isAuthenticated;
    },
    get isRoot() {
      return shell.session.isRoot;
    },
    get organizationId() {
      return shell.session.organizationId;
    },
    get pendingInitialSignIn() {
      return shell.session.pendingInitialSignIn;
    },
    get snapshot() {
      return shell.session.snapshot;
    },
    get syncEnabled() {
      return shell.session.syncEnabled;
    },
    get userId() {
      return shell.session.userId;
    },
    get userIdAcknowledged() {
      return shell.session.userIdAcknowledged;
    },
  };
}

export function createEngineSessionFacade(deps: EngineAuthFacadeDeps): Session {
  const { engine, origin, shell } = deps;
  const syncAfterAuth = createSyncAfterAuth(deps);
  return Object.assign(
    createSessionGetters(shell),
    createSessionAuthActions(deps, syncAfterAuth),
    {
      async bootstrapLocalRootContainer(isCurrent?: () => boolean) {
        const hadBefore = shell.session.containerId !== null;
        const containerId = await bootstrapEngineLocalRootContainer(
          engine,
          shell,
          isCurrent,
        );
        return {
          containerId: containerId ?? shell.session.containerId ?? "",
          created: !hadBefore && containerId !== null,
        };
      },
      async boundUserId() {
        const fp = shell.identity.signingFingerprint;
        return fp ? readEngineBoundUserId(engine, origin, fp) : null;
      },
      captureSignIn(purpose: Parameters<Session["captureSignIn"]>[0]) {
        return shell.session.captureSignIn(purpose);
      },
      renewExpired: () => shell.session.renewExpired(),
      adoptRenewal: (replacedToken: string, renewed: SessionContext) =>
        shell.session.adoptRenewal(replacedToken, renewed),
      async clearRemoteSyncState(organizationId: string) {
        const result = await engine.dispatch({
          method: "clearRemoteSyncState",
          params: { organizationId },
        });
        if (result.kind !== "remoteSyncStateCleared") {
          throw new Error(
            `Unexpected clearRemoteSyncState response: ${result.kind}`,
          );
        }
        return result.result;
      },
      completeNativeSubscriptionRestoreOrganization(organizationId: string) {
        return shell.session.completeNativeSubscriptionRestoreOrganization(
          organizationId,
        );
      },
      prepareNativeSubscriptionRestoreOrganization(
        options?: Parameters<
          Session["prepareNativeSubscriptionRestoreOrganization"]
        >[0],
      ) {
        return shell.session.prepareNativeSubscriptionRestoreOrganization(
          options,
        );
      },
      setAuthToken(authToken: string | null) {
        shell.session.setAuthToken(authToken);
        void syncAfterAuth().catch(() => undefined);
      },
      setContainerId(containerId: string | null) {
        shell.session.setContainerId(containerId);
      },
      setContext(context: Parameters<Session["setContext"]>[0]) {
        shell.session.setContext(context);
        void syncAfterAuth().catch(() => undefined);
      },
      setOrganizationId(organizationId: string | null) {
        shell.session.setOrganizationId(organizationId);
        void syncAfterAuth().catch(() => undefined);
      },
      setSyncEnabled(enabled: boolean) {
        shell.session.setSyncEnabled(enabled);
        void setEngineSyncOnline(engine, enabled && shell.network.online);
      },
      setUserId(userId: string | null) {
        shell.session.setUserId(userId);
      },
      subscribe(listener: Parameters<Session["subscribe"]>[0]) {
        return shell.session.subscribe(listener);
      },
    },
  );
}

function createPairingDeviceMethods(deps: EngineAuthFacadeDeps) {
  const { engine, origin, shell, storage } = deps;
  const polledFingerprints = new Map<string, string>();
  const ensureUnauthed = () =>
    ensureUnauthenticatedEngineSyncActive(
      engine,
      origin,
      shell.identity.signingFingerprint,
    );
  return {
    async approvePairing(
      candidate: Parameters<UserDevices["approvePairing"]>[0],
      options?: Parameters<UserDevices["approvePairing"]>[1],
    ) {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      return approveEngineDevicePairing(engine, shell, candidate, options);
    },
    async cancelPairing(pairingId: string) {
      await ensureUnauthed();
      return cancelEngineDevicePairing(engine, pairingId);
    },
    async finishPairing(
      pairingId: string,
      options?: Parameters<UserDevices["finishPairing"]>[1],
    ) {
      const signingFingerprint =
        polledFingerprints.get(pairingId) ??
        shell.identity.signingFingerprint ??
        "";
      const outcome = await finishEngineDevicePairing(
        engine,
        shell,
        pairingId,
        signingFingerprint,
        options,
        undefined,
        origin,
      );
      if (outcome.status === "paired") {
        polledFingerprints.delete(pairingId);
        await syncLiveEngineCredentials(engine, shell, origin, storage);
      }
      return outcome;
    },
    async inspectPairing(token: string) {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      return inspectEngineDevicePairing(engine, token);
    },
    async pollPairing(pairingId: string) {
      await ensureUnauthed();
      const outcome = await pollEngineDevicePairing(engine, pairingId);
      if (outcome.status === "approved") {
        polledFingerprints.set(pairingId, outcome.signingFingerprint);
        return {
          signingFingerprint: outcome.signingFingerprint,
          status: "approved" as const,
          userId: outcome.userId,
        };
      }
      return outcome;
    },
    async startPairing(options?: Parameters<UserDevices["startPairing"]>[0]) {
      await ensureUnauthed();
      return startEngineDevicePairing(engine, options?.descriptor ?? undefined);
    },
  };
}

export function createEngineDevicesFacade(
  deps: EngineAuthFacadeDeps,
): UserDevices {
  const { engine, origin, shell, storage } = deps;
  return {
    ...createPairingDeviceMethods(deps),
    async list() {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      return listEngineDevices(engine, shell);
    },
    async recoverWithSeedPhrase(seedPhrase, options) {
      await ensureUnauthenticatedEngineSyncActive(
        engine,
        origin,
        shell.identity.signingFingerprint,
      );
      const outcome = await recoverEngineWithSeedPhrase(
        engine,
        shell,
        seedPhrase,
        options,
      );
      if (outcome.status === "recovered") {
        await syncLiveEngineCredentials(engine, shell, origin, storage);
      }
      return outcome;
    },
    async remove(deviceId) {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      const outcome = await removeEngineDevice(engine, shell, deviceId, origin);
      if (outcome.status === "removed" && !outcome.thisInstall) {
        await syncLiveEngineCredentials(engine, shell, origin, storage);
      }
      return outcome;
    },
    async rename(deviceId, label) {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      return renameEngineDevice(engine, shell, deviceId, label, origin);
    },
    async updateDescriptor(deviceId, descriptor) {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      return updateEngineDeviceDescriptor(
        engine,
        shell,
        deviceId,
        descriptor,
        origin,
      );
    },
  };
}
