import type {
  DevicePairingCandidate,
  FinishDevicePairingOptions,
  RecoverWithSeedPhraseOptions,
  Session,
  SessionContext,
  Tearleads,
  UserDeviceDescriptor,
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
import {
  setEngineSyncOnline,
  syncLiveEngineCredentials,
} from "./engineDeviceSyncControl";
import type { EngineAuthFacadeDeps } from "./engineDeviceTypes";
import { nativeIdentityKeys } from "./engineIdentityKeys";

export {
  createEngineRuntimeFacade,
  createEngineTwoFactorFacade,
  createEngineUserIdentitiesFacade,
} from "./engineDeviceSecondaryFacades";
export type { EngineAuthFacadeDeps } from "./engineDeviceTypes";

/** Explicit root-key sign-in for blank/fresh test installs adding a device. */
export async function addEngineDeviceSignIn(
  engine: EngineAuthFacadeDeps["engine"],
  shell: Tearleads,
  origin: string,
  twoFactor?: Parameters<Session["login"]>[1],
): Promise<boolean> {
  const ok = await loginViaEngine(engine, shell, origin, {
    addDevice: true,
    twoFactor,
  });
  if (ok) await syncLiveEngineCredentials(engine, shell, origin);
  return ok;
}

function createSyncAfterAuth(deps: EngineAuthFacadeDeps): () => Promise<void> {
  const { engine, origin, shell } = deps;
  return () => syncLiveEngineCredentials(engine, shell, origin);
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

const SESSION_FIELDS = [
  "authToken",
  "containerId",
  "defaultOrganizationId",
  "deviceSignInRemoved",
  "documentContainerId",
  "isAuthenticated",
  "isRoot",
  "needsLocalRoot",
  "organizationId",
  "pendingInitialSignIn",
  "snapshot",
  "syncEnabled",
  "userId",
  "userIdAcknowledged",
] as const satisfies ReadonlyArray<keyof Session>;

/** Reads each field from the shell's session at the time of the call. */
function createSessionGetters(
  shell: Tearleads,
): Pick<Session, (typeof SESSION_FIELDS)[number]> {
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
    get documentContainerId() {
      return shell.session.documentContainerId;
    },
    get isAuthenticated() {
      return shell.session.isAuthenticated;
    },
    get isRoot() {
      return shell.session.isRoot;
    },
    get needsLocalRoot() {
      return shell.session.needsLocalRoot;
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
      deleteAccount: (input?: Parameters<Session["deleteAccount"]>[0]) =>
        shell.session.deleteAccount(input),
      getAccountDeletionStatus: () => shell.session.getAccountDeletionStatus(),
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
  const { engine, origin, shell } = deps;
  const polledFingerprints = new Map<string, string>();
  const ensureUnauthed = () =>
    ensureUnauthenticatedEngineSyncActive(
      engine,
      origin,
      shell.identity.signingFingerprint,
    );
  return {
    async approvePairing(
      candidate: DevicePairingCandidate,
      options?: Parameters<typeof approveEngineDevicePairing>[3],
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
      options?: FinishDevicePairingOptions,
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
        await syncLiveEngineCredentials(engine, shell, origin);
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
    async startPairing() {
      await ensureUnauthed();
      return startEngineDevicePairing(engine);
    },
  };
}

/** A user's devices: what the host does with the engine's device workflows. */
export function createEngineDevicesFacade(deps: EngineAuthFacadeDeps) {
  const { engine, origin, shell } = deps;
  return {
    ...createPairingDeviceMethods(deps),
    async list() {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      return listEngineDevices(engine, shell);
    },
    async recoverWithSeedPhrase(
      seedPhrase: string,
      options?: RecoverWithSeedPhraseOptions,
    ) {
      const outcome = await recoverEngineWithSeedPhrase(
        engine,
        shell,
        origin,
        {
          rootIdentity: await nativeIdentityKeys.derivePublic(seedPhrase),
          seedPhrase,
        },
        options,
      );
      if (outcome.status === "recovered") {
        await syncLiveEngineCredentials(engine, shell, origin);
      }
      return outcome;
    },
    async remove(deviceId: string) {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      const outcome = await removeEngineDevice(engine, shell, deviceId);
      if (outcome.status === "removed" && !outcome.thisInstall) {
        await syncLiveEngineCredentials(engine, shell, origin);
      }
      return outcome;
    },
    async rename(deviceId: string, label: string | null) {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      return renameEngineDevice(engine, shell, deviceId, label);
    },
    async updateDescriptor(
      deviceId: string,
      descriptor: UserDeviceDescriptor | null,
    ) {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      return updateEngineDeviceDescriptor(engine, shell, deviceId, descriptor);
    },
  };
}
