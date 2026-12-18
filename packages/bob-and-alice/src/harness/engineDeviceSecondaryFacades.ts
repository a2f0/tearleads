import type {
  Tearleads,
  TwoFactor,
  TwoFactorStatus,
  UserIdentities,
} from "@tearleads/client-sdk";
import {
  beginEngineTwoFactorSetup,
  createEngineIdentityLinkForUser,
  disableEngineTwoFactor,
  enableEngineTwoFactor,
  ensureAuthenticatedEngineSyncSession,
  getEngineTwoFactorStatus,
  regenerateEngineTwoFactorRecoveryCodes,
  resolveEngineVerifiedIdentity,
  verifyEngineIdentityLink,
} from "@tearleads/client-sdk/engine-workflows";
import { readEnrolledDeviceCryptoFromDb } from "./engineDeviceDb";
import { syncLiveEngineCredentials } from "./engineDeviceSyncControl";
import type { EngineAuthFacadeDeps } from "./engineDeviceTypes";

export function createEngineTwoFactorFacade(
  deps: EngineAuthFacadeDeps,
): TwoFactor {
  const { engine, origin, shell, storage } = deps;
  let pendingSetupChallenge = "";
  let cachedStatus: TwoFactorStatus | null = null;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of Array.from(listeners)) listener();
  };

  return {
    get snapshot() {
      return cachedStatus;
    },
    async beginSetup() {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      const started = await beginEngineTwoFactorSetup(engine, shell);
      pendingSetupChallenge = started.setupChallenge;
      return started.setup;
    },
    async disable(answer) {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      const next = await disableEngineTwoFactor(engine, answer);
      cachedStatus = next;
      emit();
    },
    async enable(code, options) {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      const recoveryCodes = await enableEngineTwoFactor(engine, shell, {
        code,
        rememberDevice: options?.rememberDevice === true,
        setupChallenge: pendingSetupChallenge,
      });
      pendingSetupChallenge = "";
      cachedStatus = {
        enabled: true,
        recoveryCodesRemaining: recoveryCodes.length,
        requiredByOrganizationIds:
          cachedStatus?.requiredByOrganizationIds ?? [],
        sessionVerified: true,
      };
      emit();
      await syncLiveEngineCredentials(engine, shell, origin, storage);
      await engine.dispatch({ method: "syncNow" }).catch(() => undefined);
      return recoveryCodes;
    },
    async regenerateRecoveryCodes(answer) {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      const codes = await regenerateEngineTwoFactorRecoveryCodes(
        engine,
        answer,
      );
      if (cachedStatus) {
        cachedStatus = {
          ...cachedStatus,
          recoveryCodesRemaining: codes.length,
        };
        emit();
      }
      return codes;
    },
    async status() {
      await ensureAuthenticatedEngineSyncSession(engine, origin, shell);
      const next = await getEngineTwoFactorStatus(engine);
      cachedStatus = next;
      emit();
      return next;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export function createEngineUserIdentitiesFacade(
  deps: EngineAuthFacadeDeps,
): UserIdentities {
  const { engine, origin, shell } = deps;
  return {
    async createLink(appUrl) {
      const userId = shell.session.userId;
      if (!userId) {
        throw new Error("Identity link requires a signed-in user.");
      }
      const link = await createEngineIdentityLinkForUser({
        apiBaseUrl: origin,
        appUrl,
        client: engine,
        sdk: shell,
        userId,
      });
      if (!link) {
        throw new Error("Identity link keys are unavailable.");
      }
      return link;
    },
    async createLinkFor(userId, appUrl) {
      return createEngineIdentityLinkForUser({
        apiBaseUrl: origin,
        appUrl,
        client: engine,
        sdk: shell,
        userId,
      });
    },
    async resolveVerified(userId) {
      return resolveEngineVerifiedIdentity({
        apiBaseUrl: origin,
        client: engine,
        sdk: shell,
        userId,
      });
    },
    async verifyLink(link) {
      return verifyEngineIdentityLink({
        apiBaseUrl: origin,
        client: engine,
        link,
        sdk: shell,
      });
    },
  };
}

export function createEngineRuntimeFacade(
  deps: EngineAuthFacadeDeps,
): Tearleads["runtime"] {
  const { origin, shell, storage } = deps;
  return {
    get version() {
      return shell.runtime.version;
    },
    input(containerId) {
      const base = shell.runtime.input(containerId);
      const dbCrypto = readEnrolledDeviceCryptoFromDb(
        storage.sql,
        base.auth.userId,
        origin,
      );
      return {
        ...base,
        crypto: {
          ...base.crypto,
          artifactSigner: dbCrypto.artifactSigner ?? base.crypto.artifactSigner,
          userEncryptionSecretKeys:
            dbCrypto.userEncryptionSecretKeys.length > 0
              ? dbCrypto.userEncryptionSecretKeys
              : base.crypto.userEncryptionSecretKeys,
        },
        infra: {
          ...base.infra,
          dbStatus: "ready",
        },
      };
    },
    subscribe(listener) {
      return shell.runtime.subscribe(listener);
    },
  };
}
