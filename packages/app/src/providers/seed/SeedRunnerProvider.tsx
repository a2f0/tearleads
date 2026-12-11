import { isSeedAbortError } from "@tearleads/app-domain/providers/seed/seedSession";
import {
  createContext,
  type Dispatch,
  type PropsWithChildren,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  useRef,
} from "react";
import { useAutoProvisioningStatus } from "../../identity/autoProvisioningStatus";
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import { useCryptoSession } from "../crypto/CryptoSessionProvider";
import { useDatabase } from "../db/DatabaseProvider";
import { useAppHostConfig } from "../host/AppHostConfigProvider";
import { useLog } from "../logging/LogProvider";
import { useDiagnosticBreadcrumb } from "../logging/useDiagnosticBreadcrumb";
import { useTearleads, useTearleadsRuntime } from "../sdk/TearleadsProvider";
import { useSyncMode } from "../sync-mode/SyncModeProvider";
import { runBrowserContinuitySeed } from "./browserSeedExecution";
import type { BrowserSeedOutcome } from "./browserSeedOutcome";
import { runBrowserSyncRefusalsSeed } from "./browserSyncRefusalsSeed";
import {
  INITIAL_SEED_RUNNER_STATE,
  isSeedRunnerBusy,
  type SeedActionKind,
  type SeedRunnerEvent,
  type SeedRunnerState,
  transitionSeedRunner,
} from "./seedRunnerMachine";
import {
  classifySeedFailureReason,
  createSeedRunTraceEmitter,
  type SeedRunTraceEmitter,
} from "./seedRunTrace";
import {
  SEED_ACCOUNTS_BLOCKED_REASONS,
  type SeedAccounts,
  type SeedAccountsStatus,
  useSeedAccounts,
} from "./useSeedAccounts";

export interface StartContinuitySeedOptions {
  /** Also seed the roster: derived member accounts and their additions. */
  readonly includeRoster?: boolean | undefined;
  readonly peerLabel?: string | undefined;
  readonly shareFoldersWithUserId?: string | null | undefined;
}

export interface StartSyncRefusalsSeedOptions {
  /** Also have a derived collaborator account share a folder read-only. */
  readonly includeCollaborator?: boolean | undefined;
  readonly includeRemote?: boolean | undefined;
}

export interface SeedRunnerContextValue {
  readonly canRunContinuity: boolean;
  readonly canRunSyncRefusalsLocalOnly: boolean;
  readonly canRunSyncRefusalsRemote: boolean;
  readonly cancel: () => void;
  readonly continuityAssetsAvailable: boolean;
  readonly continuityBlockedReason: string | null;
  /** Whether the accounts a seed derives can run here. */
  readonly derivedAccounts: SeedAccountsStatus;
  readonly peerSharingSupported: boolean;
  readonly reset: () => void;
  readonly startContinuitySeed: (options?: StartContinuitySeedOptions) => void;
  readonly startSyncRefusalsSeed: (
    options?: StartSyncRefusalsSeedOptions,
  ) => void;
  readonly state: SeedRunnerState;
  readonly syncRefusalsLocalBlockedReason: string | null;
  readonly syncRefusalsRemoteBlockedReason: string | null;
  readonly verifiedPeerUserId: string | null;
}

interface ActiveSeedRun {
  readonly controller: AbortController;
  readonly runId: number;
}

const SeedRunnerContext = createContext<SeedRunnerContextValue | null>(null);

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

function useAbortSeedOnIdentityChange(
  signingFingerprint: string | null,
  activeRunRef: RefObject<ActiveSeedRun | null>,
  dispatch: Dispatch<SeedRunnerEvent>,
): void {
  const previousFingerprintRef = useRef<string | null>(signingFingerprint);

  useEffect(() => {
    if (previousFingerprintRef.current === signingFingerprint) {
      return;
    }
    previousFingerprintRef.current = signingFingerprint;
    // Abort any in-flight run and move the machine into `settling` so UI
    // controls remain disabled until the aborted run's cleanup settles back
    // into `idle` — keeping state and `activeRunRef` in lockstep.
    activeRunRef.current?.controller.abort();
    dispatch({ type: "identity-changed" });
  }, [activeRunRef, dispatch, signingFingerprint]);

  useEffect(() => {
    return () => {
      activeRunRef.current?.controller.abort();
      activeRunRef.current = null;
    };
  }, [activeRunRef]);
}

function useSeedPreconditions(state: SeedRunnerState) {
  const autoProvisioning = useAutoProvisioningStatus();
  const hostConfig = useAppHostConfig();
  const { pendingInitialSignIn } = useCryptoSession();
  const database = useDatabase();
  const sdk = useTearleads();
  const runtime = useTearleadsRuntime();
  const { syncEnabled } = useSyncMode();

  const dbReady = database.status === "ready";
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
  const autoSignInPending =
    !runtime.auth.isAuthenticated &&
    pendingInitialSignIn &&
    hostConfig.profile.features.autoRegisterIdentity &&
    autoProvisioning.enabled &&
    autoProvisioning.registration.status !== "failed";
  const signingIn =
    autoProvisioning.registration.status === "running" || autoSignInPending;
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
      canRunSyncRefusalsLocalOnly:
        !isBusy && syncRefusalsLocalBlockedReason === null,
      canRunSyncRefusalsRemote: !isBusy && onlineBlockReason === null,
      continuityAssetsAvailable,
      continuityAssetsUrl,
      continuityBlockedReason,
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

function formatCancelledSummary(kind: SeedActionKind): string {
  return kind === "continuity"
    ? "Continuity seeding cancelled. Re-run to resume idempotently."
    : "Sync-refusal seeding cancelled.";
}

function useSeedRunLauncher(
  activeRunRef: RefObject<ActiveSeedRun | null>,
  dispatch: Dispatch<SeedRunnerEvent>,
) {
  const { log, logError } = useLog();
  const recordSeedBreadcrumb = useDiagnosticBreadcrumb("system-monitor");
  const nextRunIdRef = useRef(0);

  return useCallback(
    (
      kind: SeedActionKind,
      initialStep: string,
      execute: (
        runId: number,
        signal: AbortSignal,
        trace: SeedRunTraceEmitter,
      ) => Promise<BrowserSeedOutcome>,
    ) => {
      if (activeRunRef.current !== null) return;
      const runId = ++nextRunIdRef.current;
      const startedAt = Date.now();
      const controller = new AbortController();
      const trace = createSeedRunTraceEmitter({
        emit: (line) => log(`Seed: ${line}`),
        kind,
        runId,
      });
      activeRunRef.current = { controller, runId };
      dispatch({ kind, runId, step: initialStep, type: "start" });
      recordSeedBreadcrumb("seed");
      trace.phase("started");

      const releaseRun = () => {
        if (activeRunRef.current?.runId === runId) {
          activeRunRef.current = null;
        }
      };

      void execute(runId, controller.signal, trace)
        .then((outcome) => {
          releaseRun();
          trace.result({
            durationMs: Date.now() - startedAt,
            status: "completed",
          });
          dispatch({
            details: outcome.details,
            runId,
            summary: outcome.summary,
            type: "complete",
          });
        })
        .catch((error: unknown) => {
          releaseRun();
          const durationMs = Date.now() - startedAt;
          const aborted = isSeedAbortError(error) || controller.signal.aborted;
          if (aborted) {
            if (!isSeedAbortError(error)) {
              logError(`Seed error during cancel (${kind})`, error);
            }
            trace.result({ durationMs, status: "cancelled" });
            dispatch({
              runId,
              summary: formatCancelledSummary(kind),
              type: "cancelled",
            });
            return;
          }
          logError(`Seed failed (${kind})`, error);
          trace.result({
            durationMs,
            reason: classifySeedFailureReason(error),
            status: "failed",
          });
          dispatch({ error: unknownErrorMessage(error), runId, type: "fail" });
        });
    },
    [activeRunRef, dispatch, log, logError, recordSeedBreadcrumb],
  );
}

/** One run's derived accounts when the run asked for them and they can run. */
function runAccounts(
  accounts: SeedAccounts,
  requested: boolean | undefined,
  signal: AbortSignal,
) {
  if (!requested) return null;
  if (accounts.status !== "ready") {
    throw new Error(SEED_ACCOUNTS_BLOCKED_REASONS[accounts.status]);
  }
  return accounts.create(signal);
}

function useSeedActions(
  activeRunRef: RefObject<ActiveSeedRun | null>,
  dispatch: Dispatch<SeedRunnerEvent>,
  preconditions: ReturnType<typeof useSeedPreconditions>,
  accounts: SeedAccounts,
) {
  const sdk = useTearleads();
  const { syncEnabled } = useSyncMode();
  const syncEnabledRef = useRef(syncEnabled);
  useEffect(() => {
    syncEnabledRef.current = syncEnabled;
  }, [syncEnabled]);
  const { log } = useLog();
  const startRun = useSeedRunLauncher(activeRunRef, dispatch);

  const startContinuitySeed = useCallback(
    (options: StartContinuitySeedOptions = {}) => {
      const { continuityAssetsUrl, canRunContinuity } = preconditions;
      if (!continuityAssetsUrl || !canRunContinuity) return;
      startRun(
        "continuity",
        "Downloading Continuity dataset",
        async (runId, signal, trace) =>
          runBrowserContinuitySeed({
            continuityAssetsUrl,
            log,
            onProgress: (update) =>
              dispatch({ ...update, runId, type: "progress" }),
            peerLabel: options.peerLabel,
            rosterAccounts: runAccounts(
              accounts,
              options.includeRoster,
              signal,
            ),
            sdk,
            shareFoldersWithUserId: options.shareFoldersWithUserId,
            signal,
            trace,
          }),
      );
    },
    [accounts, dispatch, log, preconditions, sdk, startRun],
  );

  const startSyncRefusalsSeed = useCallback(
    (options: StartSyncRefusalsSeedOptions = {}) => {
      const includeRemote = options.includeRemote ?? true;
      const allowed = includeRemote
        ? preconditions.canRunSyncRefusalsRemote
        : preconditions.canRunSyncRefusalsLocalOnly;
      if (!allowed) return;
      startRun(
        "sync-refusals",
        includeRemote
          ? "Seeding remote sync-refusal fixtures"
          : "Seeding local sync-refusal fixtures",
        async (runId, signal, trace) =>
          runBrowserSyncRefusalsSeed({
            collaboratorAccounts: includeRemote
              ? runAccounts(accounts, options.includeCollaborator, signal)
              : null,
            getConfiguredSyncEnabled: () => syncEnabledRef.current,
            includeRemote,
            log,
            onProgress: (update) =>
              dispatch({ ...update, runId, type: "progress" }),
            sdk,
            signal,
            trace,
          }),
      );
    },
    [accounts, dispatch, log, preconditions, sdk, startRun],
  );

  const cancel = useCallback(() => {
    const active = activeRunRef.current;
    if (!active) return;
    dispatch({ runId: active.runId, type: "cancel" });
    active.controller.abort();
  }, [activeRunRef, dispatch]);

  const reset = useCallback(() => {
    dispatch({ type: "reset" });
  }, [dispatch]);

  return { cancel, reset, startContinuitySeed, startSyncRefusalsSeed };
}

/**
 * Per-pane manual seeding coordinator. Does no work on mount — runs only when
 * the user clicks an action in System Monitor's Seed tab — and keeps progress
 * alive across tab switches while aborting automatically if the identity changes
 * or the pane unmounts.
 */
export function SeedRunnerProvider({
  children,
  verifiedPeerUserId = null,
}: PropsWithChildren<{
  readonly verifiedPeerUserId?: string | null | undefined;
}>) {
  const [state, dispatch] = useReducer(
    transitionSeedRunner,
    INITIAL_SEED_RUNNER_STATE,
  );
  const activeRunRef = useRef<ActiveSeedRun | null>(null);
  const preconditions = useSeedPreconditions(state);
  useAbortSeedOnIdentityChange(
    preconditions.signingFingerprint,
    activeRunRef,
    dispatch,
  );
  const accounts = useSeedAccounts();
  const { cancel, reset, startContinuitySeed, startSyncRefusalsSeed } =
    useSeedActions(activeRunRef, dispatch, preconditions, accounts);

  const value = useMemo<SeedRunnerContextValue>(
    () => ({
      canRunContinuity: preconditions.canRunContinuity,
      canRunSyncRefusalsLocalOnly: preconditions.canRunSyncRefusalsLocalOnly,
      canRunSyncRefusalsRemote: preconditions.canRunSyncRefusalsRemote,
      cancel,
      continuityAssetsAvailable: preconditions.continuityAssetsAvailable,
      continuityBlockedReason: preconditions.continuityBlockedReason,
      derivedAccounts: accounts.status,
      peerSharingSupported: preconditions.peerSharingSupported,
      reset,
      startContinuitySeed,
      startSyncRefusalsSeed,
      state,
      syncRefusalsLocalBlockedReason:
        preconditions.syncRefusalsLocalBlockedReason,
      syncRefusalsRemoteBlockedReason:
        preconditions.syncRefusalsRemoteBlockedReason,
      verifiedPeerUserId,
    }),
    [
      accounts.status,
      cancel,
      preconditions,
      reset,
      startContinuitySeed,
      startSyncRefusalsSeed,
      state,
      verifiedPeerUserId,
    ],
  );

  return (
    <SeedRunnerContext.Provider value={value}>
      {children}
    </SeedRunnerContext.Provider>
  );
}

export function useSeedRunner(): SeedRunnerContextValue {
  const context = useContext(SeedRunnerContext);
  if (!context) {
    throw new Error("useSeedRunner must be used within a SeedRunnerProvider.");
  }
  return context;
}
