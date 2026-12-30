import type {
  EngineLiveSyncConfigKey,
  EngineLiveSyncEffect,
  EngineLiveSyncEvent,
  EngineLiveSyncState,
  EngineLiveSyncTarget,
  EngineLiveSyncTransition,
  LiveSyncCredentials,
} from "./engineLiveSyncTypes";

function canConnect(target: EngineLiveSyncTarget): boolean {
  return target.online && !target.suspended;
}

export const DEFAULT_LIVE_SYNC_RETRY_BASE_DELAY_MS = 2_000;
const MAX_LIVE_SYNC_RETRY_DELAY_MS = 30_000;

export const INITIAL_ENGINE_LIVE_SYNC_STATE: EngineLiveSyncState = {
  generation: 0,
  status: "stopped",
};

function configKeyOf(target: EngineLiveSyncTarget): EngineLiveSyncConfigKey {
  const {
    apiOrigin,
    appKind,
    deviceId,
    transparencyTrustManifestJson,
    userId,
  } = target;
  return {
    apiOrigin,
    appKind,
    deviceId,
    transparencyTrustManifestJson,
    userId,
  };
}

function sameConfigKey(
  a: EngineLiveSyncConfigKey,
  b: EngineLiveSyncConfigKey,
): boolean {
  return (
    a.apiOrigin === b.apiOrigin &&
    a.appKind === b.appKind &&
    a.deviceId === b.deviceId &&
    (a.transparencyTrustManifestJson ?? undefined) ===
      (b.transparencyTrustManifestJson ?? undefined) &&
    a.userId === b.userId
  );
}

function setOnlineEffect(
  generation: number,
  target: EngineLiveSyncTarget,
): EngineLiveSyncEffect {
  return {
    afterWorkflows: target.online && target.suspended,
    generation,
    online: canConnect(target),
    type: "set-online",
  };
}

function startTarget(
  generation: number,
  target: EngineLiveSyncTarget,
  retryAttempt = 0,
): EngineLiveSyncTransition {
  return {
    effects: [{ generation, target, type: "start" }],
    state: {
      generation,
      pendingTarget: null,
      retryAttempt,
      startedConfig: configKeyOf(target),
      status: "starting",
      target,
    },
  };
}

function retryDelayMsForAttempt(
  attempt: number,
  baseDelayMs = DEFAULT_LIVE_SYNC_RETRY_BASE_DELAY_MS,
): number {
  const scaled = baseDelayMs * 2 ** Math.min(attempt, 10);
  return Math.min(MAX_LIVE_SYNC_RETRY_DELAY_MS, scaled);
}

function stopWithLogout(generation: number): EngineLiveSyncTransition {
  const nextGeneration = generation + 1;
  return {
    effects: [{ generation: nextGeneration, type: "logout" }],
    state: { generation: nextGeneration, status: "stopped" },
  };
}

const NO_CREDENTIALS: LiveSyncCredentials = { status: "none" };

function sentCredentials(
  fingerprint: string | null,
  failedAttempts = 0,
): LiveSyncCredentials {
  return fingerprint === null
    ? NO_CREDENTIALS
    : { failedAttempts, fingerprint, status: "sent" };
}

/** Whether a timer has to send something again in this state. */
export function isLiveSyncRetryPending(state: EngineLiveSyncState): boolean {
  return (
    state.status === "retrying" ||
    (state.status === "active" && state.credentials.status === "waiting")
  );
}

function transitionActiveInputs(
  state: Extract<EngineLiveSyncState, { readonly status: "active" }>,
  target: EngineLiveSyncTarget | null,
): EngineLiveSyncTransition {
  if (!target) {
    return stopWithLogout(state.generation);
  }
  if (!sameConfigKey(state.config, configKeyOf(target))) {
    return canConnect(target)
      ? startTarget(state.generation + 1, target)
      : stopWithLogout(state.generation);
  }
  const effects: Array<EngineLiveSyncEffect> = [];
  let nextSessionToken = state.sessionToken;
  if (target.authToken !== state.sessionToken) {
    nextSessionToken = target.authToken;
    effects.push({
      generation: state.generation,
      target,
      type: "set-session",
    });
  }
  let nextCredentials = state.credentials;
  const knownFingerprint =
    nextCredentials.status === "none" ? null : nextCredentials.fingerprint;
  if (
    target.credentialsFingerprint !== null &&
    target.credentialsFingerprint !== knownFingerprint
  ) {
    nextCredentials = sentCredentials(target.credentialsFingerprint);
    effects.push({
      generation: state.generation,
      target,
      type: "install-credentials",
    });
  }
  if (canConnect(target) !== state.online) {
    effects.push(setOnlineEffect(state.generation, target));
  }
  if (effects.length === 0) {
    return { effects, state };
  }
  return {
    effects,
    state: {
      ...state,
      credentials: nextCredentials,
      online: canConnect(target),
      sessionToken: nextSessionToken,
    },
  };
}

function transitionInputsChanged(
  state: EngineLiveSyncState,
  target: EngineLiveSyncTarget | null,
): EngineLiveSyncTransition {
  switch (state.status) {
    case "stopped":
      return target && canConnect(target)
        ? startTarget(state.generation + 1, target)
        : { effects: [], state };
    case "starting":
      return target
        ? { effects: [], state: { ...state, pendingTarget: target } }
        : stopWithLogout(state.generation);
    case "retrying":
      if (!target || !canConnect(target)) {
        return {
          effects: [],
          state: { generation: state.generation + 1, status: "stopped" },
        };
      }
      if (sameConfigKey(configKeyOf(state.target), configKeyOf(target))) {
        // Keep the pending retry timer and backoff count intact when only the
        // session token or credentials changed for the same sync config.
        return { effects: [], state: { ...state, target } };
      }
      return startTarget(state.generation + 1, target);
    case "active":
      return transitionActiveInputs(state, target);
    default:
      return assertNever(state);
  }
}

function transitionStartSucceeded(
  state: EngineLiveSyncState,
  event: Extract<EngineLiveSyncEvent, { readonly type: "start-succeeded" }>,
): EngineLiveSyncTransition {
  if (state.status !== "starting" || state.generation !== event.generation) {
    return { effects: [], state };
  }
  const effective = state.pendingTarget ?? state.target;
  if (!sameConfigKey(state.startedConfig, configKeyOf(effective))) {
    return canConnect(effective)
      ? startTarget(state.generation + 1, effective)
      : stopWithLogout(state.generation);
  }
  const effects: Array<EngineLiveSyncEffect> = [];
  if (effective.authToken !== state.target.authToken) {
    effects.push({
      generation: state.generation,
      target: effective,
      type: "set-session",
    });
  }
  if (effective.credentialsFingerprint !== null) {
    effects.push({
      generation: state.generation,
      target: effective,
      type: "install-credentials",
    });
  }
  if (canConnect(effective) !== event.online) {
    effects.push(setOnlineEffect(state.generation, effective));
  }
  return {
    effects,
    state: {
      config: state.startedConfig,
      generation: state.generation,
      credentials: sentCredentials(effective.credentialsFingerprint),
      online: canConnect(effective),
      sessionToken: effective.authToken,
      status: "active",
    },
  };
}

function transitionCredentialsFailed(
  state: EngineLiveSyncState,
  event: Extract<
    EngineLiveSyncEvent,
    { readonly type: "credentials-install-failed" }
  >,
): EngineLiveSyncTransition {
  if (
    state.status !== "active" ||
    state.generation !== event.generation ||
    state.credentials.status !== "sent" ||
    state.credentials.fingerprint !== event.credentialsFingerprint
  ) {
    return { effects: [], state };
  }
  const { generation } = state;
  const { failedAttempts, fingerprint } = state.credentials;
  if (event.isDeviceRemoved) {
    return {
      effects: [{ generation, type: "report-device-removed" }],
      state: { ...state, credentials: { fingerprint, status: "refused" } },
    };
  }
  const delayMs = retryDelayMsForAttempt(
    failedAttempts,
    event.baseRetryDelayMs,
  );
  return {
    effects: [
      {
        credentialsFingerprint: fingerprint,
        delayMs,
        generation,
        type: "schedule-credentials-retry",
      },
    ],
    state: {
      ...state,
      credentials: {
        failedAttempts: failedAttempts + 1,
        fingerprint,
        status: "waiting",
      },
    },
  };
}

function transitionCredentialsRetryDue(
  state: EngineLiveSyncState,
  {
    credentialsFingerprint,
    generation,
    target,
  }: Extract<EngineLiveSyncEvent, { readonly type: "credentials-retry-due" }>,
): EngineLiveSyncTransition {
  if (
    state.status !== "active" ||
    state.generation !== generation ||
    state.credentials.status !== "waiting" ||
    state.credentials.fingerprint !== credentialsFingerprint
  ) {
    return { effects: [], state };
  }
  if (target?.credentialsFingerprint !== credentialsFingerprint) {
    // They are gone for now. Forgotten, they are sent as soon as they are back.
    return { effects: [], state: { ...state, credentials: NO_CREDENTIALS } };
  }
  const { failedAttempts, fingerprint } = state.credentials;
  return {
    effects: [{ generation, target, type: "install-credentials" }],
    state: {
      ...state,
      credentials: sentCredentials(fingerprint, failedAttempts),
    },
  };
}

function assertNever(value: never): never {
  throw new Error(`Unhandled engine live sync value: ${JSON.stringify(value)}`);
}

/**
 * Pure state machine governing Rust engine live sync (`syncStart`,
 * `syncSetSession`, `syncInstallCredentials`, `syncLogout`). Every start/stop
 * boundary bumps a monotonic `generation` so late responses from superseded
 * sync sessions never overwrite newer state.
 */
export function transitionEngineLiveSyncState(
  state: EngineLiveSyncState,
  event: EngineLiveSyncEvent,
): EngineLiveSyncTransition {
  switch (event.type) {
    case "client-changed":
    case "engine-restarted":
      return {
        effects: [],
        state: { generation: state.generation + 1, status: "stopped" },
      };
    case "inputs-changed":
      return transitionInputsChanged(state, event.target);
    case "start-succeeded":
      return transitionStartSucceeded(state, event);
    case "start-failed": {
      if (
        state.status !== "starting" ||
        state.generation !== event.generation
      ) {
        return { effects: [], state };
      }
      const nextTarget = state.pendingTarget ?? state.target;
      if (!canConnect(nextTarget)) {
        // Sync starts again once the inputs can connect, not on a timer.
        return {
          effects: [],
          state: { generation: state.generation + 1, status: "stopped" },
        };
      }
      const delayMs = retryDelayMsForAttempt(
        state.retryAttempt,
        event.baseRetryDelayMs,
      );
      return {
        effects: [
          {
            delayMs,
            generation: state.generation,
            type: "schedule-retry",
          },
        ],
        state: {
          generation: state.generation,
          retryAttempt: state.retryAttempt + 1,
          status: "retrying",
          target: nextTarget,
        },
      };
    }
    case "retry-start":
      if (
        state.status !== "retrying" ||
        state.generation !== event.generation
      ) {
        return { effects: [], state };
      }
      return startTarget(
        state.generation + 1,
        state.target,
        state.retryAttempt,
      );
    case "credentials-install-failed":
      return transitionCredentialsFailed(state, event);
    case "credentials-retry-due":
      return transitionCredentialsRetryDue(state, event);
    default:
      return assertNever(event);
  }
}
