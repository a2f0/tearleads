import type { ContainerNode, EngineClient } from "@tearleads/client-sdk";
import {
  classifyDatabaseFailure,
  retryWhileDatabaseBusy,
} from "@tearleads/client-sdk/sqlite";
import type { useTearleads } from "../../../providers/sdk/TearleadsProvider";
import type { RosterProfileBinding } from "../../../stores/org-manager/rosterProfileDisplayNames";
import { hydrateRosterProfileDocument } from "../../../stores/org-manager/rosterProfileHydration";
import {
  initialRosterProfileHydration,
  type RosterProfileHydrationEvent,
  transitionRosterProfileHydration,
} from "../../../stores/org-manager/rosterProfileHydrationMachine";
import {
  type RosterProfilePullOutcome,
  recordRosterProfilePull,
  selectRosterProfilePulls,
} from "../../../stores/org-manager/rosterProfilePullLedger";

/** One load's hydration budget, matching Explorer's attribution probe. */
export const MAX_ROSTER_PROFILE_HYDRATIONS_PER_LOAD = 32;

/** How long a pass stopped by a busy refusal waits before it pulls again. */
const ROSTER_PROFILE_BUSY_PAUSE_MS = 1_000;

type RosterProfilePassEnd = Extract<
  RosterProfileHydrationEvent,
  { type: "busy" | "containerMissing" | "finished" }
>;

export interface RosterProfileHydrationInput {
  readonly engineClient: EngineClient | null;
  readonly findRosterProfileContainer: () => Promise<ContainerNode | null>;
  readonly organizationId: string;
  readonly subscribeToContainers: (listener: () => void) => () => void;
  readonly tearleads: ReturnType<typeof useTearleads>;
}

/**
 * Pulls, one at a time, any roster profiles this device still holds no row
 * for. Member devices discover and pull roster profiles in the background via
 * the Roster Profiles independent root, so this fallback only runs if Org
 * Manager opens before background sync has persisted every profile. Rows
 * persist, so a later load only hydrates what is still missing. Each pulled
 * profile reaches the caller through `documents.subscribe`. A profile that
 * fails to pull is logged and skipped, and later loads try it after the others
 * (`rosterProfilePullLedger`). A profile still refused behind another tab's
 * transaction ends the pass and keeps its place, and the pass resumes there
 * after a pause.
 */
async function hydrateMissingRosterProfiles(
  input: RosterProfileHydrationInput & {
    readonly bindings: ReadonlyArray<RosterProfileBinding>;
    readonly signal: AbortSignal;
  },
): Promise<RosterProfilePassEnd> {
  const container = await input.findRosterProfileContainer();
  if (!container) return { type: "containerMissing" };
  const bindings = selectRosterProfilePulls(
    input.tearleads,
    input.bindings,
    MAX_ROSTER_PROFILE_HYDRATIONS_PER_LOAD,
  );
  for (const [index, binding] of bindings.entries()) {
    if (input.signal.aborted) break;
    const outcome = await pullRosterProfile(input, container.id, binding);
    if (input.signal.aborted) break;
    recordRosterProfilePull(input.tearleads, binding, outcome);
    // Another tab's transaction holds the whole database, so the profiles
    // after this one would wait out the same refusals.
    if (outcome === "busy") {
      return { type: "busy", bindings: bindings.slice(index) };
    }
  }
  return { type: "finished" };
}

/**
 * Pulls one roster profile, again while the SQLite worker refuses it behind
 * another tab's transaction; a pull still refused ends `busy` (#3360).
 */
async function pullRosterProfile(
  input: RosterProfileHydrationInput & { readonly signal: AbortSignal },
  containerId: string,
  binding: RosterProfileBinding,
): Promise<RosterProfilePullOutcome> {
  if (input.engineClient) {
    try {
      await input.engineClient.dispatch({ method: "syncNow" });
      return "completed";
    } catch {
      return "failed";
    }
  }
  try {
    const completed = await retryWhileDatabaseBusy(
      () =>
        hydrateRosterProfileDocument({
          containerId,
          documents: input.tearleads.documents,
          organizationId: input.organizationId,
          profileDocumentId: binding.profileDocumentId,
          signal: input.signal,
          userId: binding.userId,
        }),
      { isCurrent: () => !input.signal.aborted },
    );
    return completed ? "completed" : "failed";
  } catch (error) {
    const message = "Failed to hydrate an organization roster profile";
    // A refusal behind another tab's transaction is retried, not reported.
    if (classifyDatabaseFailure(error) === "busy") {
      if (!input.signal.aborted) {
        input.tearleads.log(`${message}: the database is busy in another tab`);
      }
      return "busy";
    }
    if (!input.signal.aborted) input.tearleads.logError(message, error);
    return "failed";
  }
}

/** Runs one load's `RosterProfileHydration` machine and its pulls. */
export function startRosterProfileHydration(
  input: RosterProfileHydrationInput & {
    readonly enabled?: boolean | undefined;
  },
) {
  let state = initialRosterProfileHydration(input.enabled ?? true);
  const abort = new AbortController();
  let busyPause: ReturnType<typeof setTimeout> | undefined;
  const pull = async (bindings: ReadonlyArray<RosterProfileBinding>) => {
    let passEnd: RosterProfilePassEnd = { type: "finished" };
    try {
      passEnd = await hydrateMissingRosterProfiles({
        ...input,
        bindings,
        signal: abort.signal,
      });
    } catch (error) {
      if (!abort.signal.aborted) {
        input.tearleads.logError(
          "Failed to hydrate organization roster profiles",
          error,
        );
      }
    }
    dispatch(passEnd);
  };
  const dispatch = (event: RosterProfileHydrationEvent) => {
    if (abort.signal.aborted) return;
    const previous = state;
    state = transitionRosterProfileHydration(previous, event);
    if (
      state.status === "running" &&
      (previous.status !== "running" || previous.attempt !== state.attempt)
    ) {
      void pull(state.bindings);
    }
    if (state.status === "waitingBusy" && previous.status !== "waitingBusy") {
      busyPause = setTimeout(
        () => dispatch({ type: "busyPauseEnded" }),
        ROSTER_PROFILE_BUSY_PAUSE_MS,
      );
    }
  };
  const unsubscribe =
    state.status === "disabled"
      ? undefined
      : input.subscribeToContainers(() =>
          dispatch({ type: "containersChanged" }),
        );
  return {
    profilesMissing: (bindings: ReadonlyArray<RosterProfileBinding>) =>
      dispatch({ type: "profilesMissing", bindings }),
    stop: () => {
      abort.abort();
      clearTimeout(busyPause);
      unsubscribe?.();
    },
  };
}
