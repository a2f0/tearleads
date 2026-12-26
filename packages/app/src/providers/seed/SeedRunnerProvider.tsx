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
import { unknownErrorMessage } from "../../utils/unknownErrorMessage";
import { useIdentityEngineClient } from "../engine/useIdentityEngineClient";
import { useLog } from "../logging/LogProvider";
import { useDiagnosticBreadcrumb } from "../logging/useDiagnosticBreadcrumb";
import { useTearleads } from "../sdk/TearleadsProvider";
import { useSyncMode } from "../sync-mode/SyncModeProvider";
import { runBrowserContinuitySeed } from "./browserSeedExecution";
import type { BrowserSeedOutcome } from "./browserSeedOutcome";
import { runBrowserSyncRefusalsSeed } from "./browserSyncRefusalsSeed";
import { useSeedPreconditions } from "./seedPreconditions";
import {
  INITIAL_SEED_RUNNER_STATE,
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
  readonly canRunDisasterRecovery: boolean;
  readonly canRunSyncRefusalsLocalOnly: boolean;
  readonly canRunSyncRefusalsRemote: boolean;
  readonly cancel: () => void;
  readonly continuityAssetsAvailable: boolean;
  readonly continuityBlockedReason: string | null;
  /** Whether the accounts a seed derives can run here. */
  readonly derivedAccounts: SeedAccountsStatus;
  readonly disasterRecoveryBlockedReason: string | null;
  readonly peerSharingSupported: boolean;
  readonly reset: () => void;
  readonly startContinuitySeed: (options?: StartContinuitySeedOptions) => void;
  readonly startDisasterRecoverySeed: () => void;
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

function useAbortSeedOnIdentityChange(
  signingFingerprint: string | null,
  isAuthenticated: boolean,
  activeRunRef: RefObject<ActiveSeedRun | null>,
  dispatch: Dispatch<SeedRunnerEvent>,
): void {
  const previousFingerprintRef = useRef<string | null>(signingFingerprint);
  const previousAuthenticatedRef = useRef<boolean>(isAuthenticated);

  useEffect(() => {
    const fingerprintChanged =
      previousFingerprintRef.current !== signingFingerprint;
    const loggedOut = previousAuthenticatedRef.current && !isAuthenticated;
    previousFingerprintRef.current = signingFingerprint;
    previousAuthenticatedRef.current = isAuthenticated;
    if (!fingerprintChanged && !loggedOut) {
      return;
    }
    // Abort any in-flight run on identity switch or logout and move the machine
    // into `settling` so UI controls remain disabled until cleanup settles —
    // preventing post-logout writes (e.g. local favorites) from racing with wipe.
    activeRunRef.current?.controller.abort();
    dispatch({ type: "identity-changed" });
  }, [activeRunRef, dispatch, isAuthenticated, signingFingerprint]);

  useEffect(() => {
    return () => {
      activeRunRef.current?.controller.abort();
      activeRunRef.current = null;
    };
  }, [activeRunRef]);
}

function formatCancelledSummary(kind: SeedActionKind): string {
  switch (kind) {
    case "continuity":
      return "Continuity seeding cancelled. Re-run to resume idempotently.";
    case "disaster-recovery":
      return "Disaster recovery seeding cancelled.";
    case "sync-refusals":
      return "Sync-refusal seeding cancelled.";
  }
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

/** Cancels the active run, or clears a finished run's outcome. */
function useSeedRunControls(
  activeRunRef: RefObject<ActiveSeedRun | null>,
  dispatch: Dispatch<SeedRunnerEvent>,
) {
  const cancel = useCallback(() => {
    const active = activeRunRef.current;
    if (!active) return;
    dispatch({ runId: active.runId, type: "cancel" });
    active.controller.abort();
  }, [activeRunRef, dispatch]);
  const reset = useCallback(() => {
    dispatch({ type: "reset" });
  }, [dispatch]);
  return { cancel, reset };
}

/** Starts the disaster recovery seed when its preconditions allow. */
function useDisasterRecoverySeedAction(
  canRun: boolean,
  startRun: ReturnType<typeof useSeedRunLauncher>,
) {
  return useCallback(() => {
    if (!canRun) return;
    startRun(
      "disaster-recovery",
      "Seeding disaster recovery fixtures",
      async () => {
        throw new Error(
          "Disaster recovery seeding is not yet supported on the Rust engine path.",
        );
      },
    );
  }, [canRun, startRun]);
}

function useSyncEnabledRef(): RefObject<boolean> {
  const { syncEnabled } = useSyncMode();
  const ref = useRef(syncEnabled);
  useEffect(() => {
    ref.current = syncEnabled;
  }, [syncEnabled]);
  return ref;
}

function useSyncRefusalsSeedAction(input: {
  readonly accounts: SeedAccounts;
  readonly dispatch: Dispatch<SeedRunnerEvent>;
  readonly engineClient: ReturnType<typeof useIdentityEngineClient>;
  readonly log: (message: string) => void;
  readonly preconditions: ReturnType<typeof useSeedPreconditions>;
  readonly sdk: ReturnType<typeof useTearleads>;
  readonly startRun: ReturnType<typeof useSeedRunLauncher>;
  readonly syncEnabledRef: RefObject<boolean>;
}) {
  const {
    accounts,
    dispatch,
    engineClient,
    log,
    preconditions,
    sdk,
    startRun,
    syncEnabledRef,
  } = input;
  return useCallback(
    (options: StartSyncRefusalsSeedOptions = {}) => {
      const includeRemote = options.includeRemote ?? true;
      const allowed = includeRemote
        ? preconditions.canRunSyncRefusalsRemote
        : preconditions.canRunSyncRefusalsLocalOnly;
      if (!allowed) return;
      if (preconditions.rustEngineBacked && !engineClient) return;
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
            engineClient,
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
    [
      accounts,
      dispatch,
      engineClient,
      log,
      preconditions,
      sdk,
      startRun,
      syncEnabledRef,
    ],
  );
}

function useSeedActions(
  activeRunRef: RefObject<ActiveSeedRun | null>,
  dispatch: Dispatch<SeedRunnerEvent>,
  preconditions: ReturnType<typeof useSeedPreconditions>,
  accounts: SeedAccounts,
) {
  const sdk = useTearleads();
  const engineClient = useIdentityEngineClient();
  const syncEnabledRef = useSyncEnabledRef();
  const { log } = useLog();
  const startRun = useSeedRunLauncher(activeRunRef, dispatch);
  const startDisasterRecoverySeed = useDisasterRecoverySeedAction(
    preconditions.canRunDisasterRecovery,
    startRun,
  );
  const startSyncRefusalsSeed = useSyncRefusalsSeedAction({
    accounts,
    dispatch,
    engineClient,
    log,
    preconditions,
    sdk,
    startRun,
    syncEnabledRef,
  });

  const startContinuitySeed = useCallback(
    (options: StartContinuitySeedOptions = {}) => {
      const { continuityAssetsUrl, canRunContinuity, rustEngineBacked } =
        preconditions;
      if (!continuityAssetsUrl || !canRunContinuity) return;
      if (
        rustEngineBacked &&
        (!engineClient ||
          options.includeRoster === true ||
          Boolean(options.shareFoldersWithUserId))
      ) {
        return;
      }
      startRun(
        "continuity",
        "Downloading Continuity dataset",
        async (runId, signal, trace) =>
          runBrowserContinuitySeed({
            apiBaseUrl: preconditions.apiBaseUrl,
            continuityAssetsUrl,
            engineClient,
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
    [accounts, dispatch, engineClient, log, preconditions, sdk, startRun],
  );

  const { cancel, reset } = useSeedRunControls(activeRunRef, dispatch);

  return {
    cancel,
    reset,
    startContinuitySeed,
    startDisasterRecoverySeed,
    startSyncRefusalsSeed,
  };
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
    preconditions.isAuthenticated,
    activeRunRef,
    dispatch,
  );
  const accounts = useSeedAccounts();
  const {
    cancel,
    reset,
    startContinuitySeed,
    startDisasterRecoverySeed,
    startSyncRefusalsSeed,
  } = useSeedActions(activeRunRef, dispatch, preconditions, accounts);

  const value = useMemo<SeedRunnerContextValue>(
    () => ({
      canRunContinuity: preconditions.canRunContinuity,
      canRunDisasterRecovery: preconditions.canRunDisasterRecovery,
      canRunSyncRefusalsLocalOnly: preconditions.canRunSyncRefusalsLocalOnly,
      canRunSyncRefusalsRemote: preconditions.canRunSyncRefusalsRemote,
      cancel,
      continuityAssetsAvailable: preconditions.continuityAssetsAvailable,
      continuityBlockedReason: preconditions.continuityBlockedReason,
      derivedAccounts: preconditions.rustEngineBacked
        ? "unsupported"
        : accounts.status,
      disasterRecoveryBlockedReason:
        preconditions.disasterRecoveryBlockedReason,
      peerSharingSupported: preconditions.peerSharingSupported,
      reset,
      startContinuitySeed,
      startDisasterRecoverySeed,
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
      startDisasterRecoverySeed,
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
