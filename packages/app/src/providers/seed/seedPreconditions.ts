import { useMemo } from "react";
import { useAccountBootstrapPhase } from "../../identity/useAccountBootstrapProgress";
import { useDatabase } from "../db/DatabaseProvider";
import { useAppHostConfig } from "../host/AppHostConfigProvider";
import { useTearleads, useTearleadsRuntime } from "../sdk/TearleadsProvider";
import { useSyncMode } from "../sync-mode/SyncModeProvider";
import { isSeedRunnerBusy, type SeedRunnerState } from "./seedRunnerMachine";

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

export function useSeedPreconditions(state: SeedRunnerState) {
  const accountBootstrapPhase = useAccountBootstrapPhase();
  const hostConfig = useAppHostConfig();
  const database = useDatabase();
  const sdk = useTearleads();
  const runtime = useTearleadsRuntime();
  const { syncEnabled } = useSyncMode();

  // Seeding executes through the legacy SQLite `requireExecSql` path, so keep
  // it blocked when `useDatabase()` is bridged onto the Rust engine.
  const dbReady = database.status === "ready" && !database.rustEngineBacked;
  const isPersonalOrg =
    runtime.auth.organizationId !== null &&
    runtime.auth.organizationId === runtime.auth.defaultOrganizationId;
  const continuityAssetsUrl = hostConfig.continuityAssetsUrl;
  const continuityAssetsAvailable = Boolean(continuityAssetsUrl);
  const onlineBlockReason = resolveOnlineSeedBlockReason({
    dbReady,
    isAuthenticated: runtime.auth.isAuthenticated,
    isPersonalOrg,
    online: runtime.state.online,
    syncEnabled,
  });
  const continuityBlockedReason = !continuityAssetsAvailable
    ? "Continuity dataset assets are not packaged on this host."
    : onlineBlockReason;
  const inOtherOrganization =
    runtime.auth.defaultOrganizationId !== null &&
    runtime.auth.organizationId !== null &&
    runtime.auth.organizationId !== runtime.auth.defaultOrganizationId;
  // Registration commits the personal organization before `/auth/verify` lands.
  // Hold local-only seeding until automatic registration/sign-in settles so the
  // session-boundary rotation on sign-in does not retire the seed writer scope.
  const signingIn =
    accountBootstrapPhase === "signing-in" ||
    accountBootstrapPhase === "creating-account";
  const syncRefusalsLocalBlockedReason = resolveLocalOnlySeedBlockReason({
    dbReady,
    hasIdentity: Boolean(runtime.crypto.signingFingerprint),
    hasOrganization: Boolean(
      runtime.auth.defaultOrganizationId ?? runtime.auth.organizationId,
    ),
    hasRoot: Boolean(runtime.auth.rootContainerId ?? sdk.session.containerId),
    inOtherOrganization,
    signingIn,
  });
  const isBusy = isSeedRunnerBusy(state);
  const signingFingerprint = runtime.crypto.signingFingerprint;
  const peerSharingSupported = hostConfig.profile.features.panePeerUserIds;

  return useMemo(
    () => ({
      canRunContinuity: !isBusy && continuityBlockedReason === null,
      canRunDisasterRecovery: !isBusy && onlineBlockReason === null,
      canRunSyncRefusalsLocalOnly:
        !isBusy && syncRefusalsLocalBlockedReason === null,
      canRunSyncRefusalsRemote: !isBusy && onlineBlockReason === null,
      continuityAssetsAvailable,
      continuityAssetsUrl,
      continuityBlockedReason,
      disasterRecoveryBlockedReason: onlineBlockReason,
      peerSharingSupported,
      signingFingerprint,
      syncRefusalsLocalBlockedReason,
      syncRefusalsRemoteBlockedReason: onlineBlockReason,
    }),
    [
      continuityAssetsAvailable,
      continuityAssetsUrl,
      continuityBlockedReason,
      isBusy,
      onlineBlockReason,
      peerSharingSupported,
      signingFingerprint,
      syncRefusalsLocalBlockedReason,
    ],
  );
}
