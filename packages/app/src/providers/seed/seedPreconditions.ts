import { useMemo } from "react";
import { useAccountBootstrapPhase } from "../../identity/onboarding/useAccountBootstrapProgress";
import { useDatabase } from "../db/DatabaseProvider";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
import { useAppHostConfig } from "../host/AppHostConfigProvider";
import { useTearleads, useTearleadsRuntime } from "../sdk/TearleadsProvider";
import { useSyncMode } from "../sync-mode/SyncModeProvider";
import { isSeedRunnerBusy, type SeedRunnerState } from "./seedRunnerMachine";

const RUST_ENGINE_UNWIRED_SEED_REASON =
  "This seed mode is not yet wired to the Rust engine.";
const RUST_ENGINE_LOCAL_SEED_DISABLED_REASON =
  "Local fixture seeding is disabled in this build.";

function resolveOnlineSeedBlockReason(input: {
  readonly dbReady: boolean;
  readonly isAuthenticated: boolean;
  readonly isPersonalOrg: boolean;
  readonly online: boolean;
  readonly syncEnabled: boolean;
}): string | null {
  if (!input.dbReady) return "Waiting for local database to finish loading.";
  if (!input.isAuthenticated) return "Sign in to seed synced fixtures.";
  if (!input.syncEnabled) return "Turn on sync mode to seed synced fixtures.";
  if (!input.online) return "Go online to seed synced fixtures.";
  if (!input.isPersonalOrg) {
    return "Switch back to your personal organization before seeding.";
  }
  return null;
}

function resolveLocalOnlySeedBlockReason(input: {
  readonly dbReady: boolean;
  readonly hasIdentity: boolean;
  readonly hasOrganization: boolean;
  readonly hasRoot: boolean;
  readonly inOtherOrganization: boolean;
  readonly signingIn: boolean;
}): string | null {
  if (!input.dbReady) return "Waiting for local database to finish loading.";
  if (!input.hasIdentity || !input.hasRoot || !input.hasOrganization) {
    return "Waiting for a registered personal organization and root folder.";
  }
  if (input.signingIn) {
    return "Waiting for account sign-in to finish.";
  }
  if (input.inOtherOrganization) {
    return "Switch back to your personal organization before seeding.";
  }
  return null;
}

function computeSeedBlockReasons(input: {
  readonly accountBootstrapPhase: ReturnType<typeof useAccountBootstrapPhase>;
  readonly continuityAssetsAvailable: boolean;
  readonly dbReady: boolean;
  readonly localSeedingAllowed: boolean;
  readonly runtime: ReturnType<typeof useTearleadsRuntime>;
  readonly rustEngineBacked: boolean;
  readonly documentContainerId: string | null;
  readonly syncEnabled: boolean;
}) {
  const { auth, crypto, state } = input.runtime;
  const isPersonalOrg =
    auth.organizationId !== null &&
    auth.organizationId === auth.defaultOrganizationId;
  const onlineBlockReason = resolveOnlineSeedBlockReason({
    dbReady: input.dbReady,
    isAuthenticated: auth.isAuthenticated,
    isPersonalOrg,
    online: state.online,
    syncEnabled: input.syncEnabled,
  });
  const unwiredOrOnline = input.rustEngineBacked
    ? RUST_ENGINE_UNWIRED_SEED_REASON
    : onlineBlockReason;
  const inOtherOrganization =
    auth.defaultOrganizationId !== null &&
    auth.organizationId !== null &&
    auth.organizationId !== auth.defaultOrganizationId;
  // Registration commits the personal organization before `/auth/verify` lands.
  // Hold local-only seeding until automatic registration/sign-in settles so the
  // session-boundary rotation on sign-in does not retire the seed writer scope.
  const signingIn =
    input.accountBootstrapPhase === "signing-in" ||
    input.accountBootstrapPhase === "creating-account";
  const localSeedOptInBlocked =
    input.rustEngineBacked && !input.localSeedingAllowed
      ? RUST_ENGINE_LOCAL_SEED_DISABLED_REASON
      : null;
  return {
    continuityBlockedReason: !input.continuityAssetsAvailable
      ? "Continuity dataset assets are not packaged on this host."
      : (localSeedOptInBlocked ?? onlineBlockReason),
    disasterRecoveryBlockedReason: unwiredOrOnline,
    syncRefusalsLocalBlockedReason:
      localSeedOptInBlocked ??
      resolveLocalOnlySeedBlockReason({
        dbReady: input.dbReady,
        hasIdentity: Boolean(crypto.signingFingerprint),
        hasOrganization: Boolean(
          auth.defaultOrganizationId ?? auth.organizationId,
        ),
        hasRoot: Boolean(input.documentContainerId),
        inOtherOrganization,
        signingIn,
      }),
    syncRefusalsRemoteBlockedReason: unwiredOrOnline,
  };
}

export function useSeedPreconditions(state: SeedRunnerState) {
  const accountBootstrapPhase = useAccountBootstrapPhase();
  const hostConfig = useAppHostConfig();
  const database = useDatabase();
  const engineClient = useIdentityEngineClient();
  const sdk = useTearleads();
  const runtime = useTearleadsRuntime();
  const { syncEnabled } = useSyncMode();

  const rustEngineBacked = database.rustEngineBacked === true;
  const dbReady =
    database.status === "ready" && (!rustEngineBacked || engineClient !== null);
  const continuityAssetsUrl = hostConfig.continuityAssetsUrl;
  const continuityAssetsAvailable = Boolean(continuityAssetsUrl);
  const reasons = computeSeedBlockReasons({
    accountBootstrapPhase,
    continuityAssetsAvailable,
    dbReady,
    localSeedingAllowed: hostConfig.allowLocalSeeding === true,
    runtime,
    rustEngineBacked,
    documentContainerId: sdk.session.documentContainerId,
    syncEnabled,
  });
  const isBusy = isSeedRunnerBusy(state);
  const signingFingerprint = runtime.crypto.signingFingerprint;
  const peerSharingSupported =
    hostConfig.profile.features.panePeerUserIds && !rustEngineBacked;

  const apiBaseUrl = hostConfig.apiBaseUrl;
  const isAuthenticated = runtime.auth.isAuthenticated;
  return useMemo(
    () => ({
      apiBaseUrl,
      canRunContinuity: !isBusy && reasons.continuityBlockedReason === null,
      canRunDisasterRecovery:
        !isBusy && reasons.disasterRecoveryBlockedReason === null,
      canRunSyncRefusalsLocalOnly:
        !isBusy && reasons.syncRefusalsLocalBlockedReason === null,
      canRunSyncRefusalsRemote:
        !isBusy && reasons.syncRefusalsRemoteBlockedReason === null,
      continuityAssetsAvailable,
      continuityAssetsUrl,
      continuityBlockedReason: reasons.continuityBlockedReason,
      disasterRecoveryBlockedReason: reasons.disasterRecoveryBlockedReason,
      isAuthenticated,
      peerSharingSupported,
      rustEngineBacked,
      signingFingerprint,
      syncRefusalsLocalBlockedReason: reasons.syncRefusalsLocalBlockedReason,
      syncRefusalsRemoteBlockedReason: reasons.syncRefusalsRemoteBlockedReason,
    }),
    [
      apiBaseUrl,
      continuityAssetsAvailable,
      continuityAssetsUrl,
      isAuthenticated,
      isBusy,
      peerSharingSupported,
      reasons.continuityBlockedReason,
      reasons.disasterRecoveryBlockedReason,
      reasons.syncRefusalsLocalBlockedReason,
      reasons.syncRefusalsRemoteBlockedReason,
      rustEngineBacked,
      signingFingerprint,
    ],
  );
}
