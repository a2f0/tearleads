import type { BackgroundAudioSnapshot } from "app/host/AppHostConfig";

export interface NativeBackgroundAudioStatePayload {
  readonly durationSeconds?: unknown;
  readonly message?: unknown;
  readonly positionSeconds?: unknown;
  readonly status?: unknown;
  readonly title?: unknown;
  readonly trackId?: unknown;
}

export type CapacitorBackgroundAudioLifecycle =
  | { readonly kind: "ready" }
  | { readonly kind: "loading-local"; readonly requestId: number }
  | { readonly kind: "stopping"; readonly requestId: number };

export type CapacitorBackgroundAudioCacheOwnership =
  | { readonly kind: "none" }
  | { readonly kind: "owned"; readonly path: string }
  | { readonly kind: "unowned" };

export interface CapacitorBackgroundAudioState {
  readonly cacheOwnership: CapacitorBackgroundAudioCacheOwnership;
  readonly lifecycle: CapacitorBackgroundAudioLifecycle;
  readonly requestId: number;
  readonly snapshot: BackgroundAudioSnapshot;
}

export const INITIAL_CAPACITOR_BACKGROUND_AUDIO_STATE: CapacitorBackgroundAudioState =
  {
    cacheOwnership: { kind: "none" },
    lifecycle: { kind: "ready" },
    requestId: 0,
    snapshot: { status: "idle" },
  };

export type CapacitorBackgroundAudioEvent =
  | {
      readonly adoptSnapshot: boolean;
      readonly snapshot: BackgroundAudioSnapshot;
      readonly type: "startup-adopted";
    }
  | {
      readonly requestId: number;
      readonly title: string;
      readonly trackId: string;
      readonly type: "load-started";
    }
  | {
      readonly requestId: number;
      readonly type: "handoff-started";
    }
  | {
      readonly cachePath: string;
      readonly requestId: number;
      readonly snapshot: BackgroundAudioSnapshot;
      readonly type: "handoff-succeeded";
    }
  | {
      readonly message: string;
      readonly requestId: number;
      readonly stagedPath: string | null;
      readonly title: string;
      readonly trackId: string;
      readonly type: "load-failed";
    }
  | {
      readonly snapshot: BackgroundAudioSnapshot;
      readonly type: "native-state";
    }
  | {
      readonly type: "stop-requested";
    }
  | {
      readonly requestId: number;
      readonly type: "stop-settled";
    }
  | {
      readonly type: "unowned-swept";
    };

export interface CapacitorBackgroundAudioTransition {
  readonly pathsToDelete: ReadonlyArray<string>;
  readonly state: CapacitorBackgroundAudioState;
}

const MIME_AUDIO_EXTENSIONS: Readonly<Record<string, string>> = {
  "audio/aac": ".aac",
  "audio/aiff": ".aiff",
  "audio/flac": ".flac",
  "audio/m4a": ".m4a",
  "audio/mp3": ".mp3",
  "audio/mp4": ".m4a",
  "audio/mpeg": ".mp3",
  "audio/ogg": ".ogg",
  "audio/opus": ".opus",
  "audio/wav": ".wav",
  "audio/webm": ".webm",
  "audio/x-aiff": ".aiff",
  "audio/x-flac": ".flac",
  "audio/x-m4a": ".m4a",
  "audio/x-wav": ".wav",
};

/**
 * Ensures staged audio cache filenames carry a format extension when the
 * source filename (such as an unnamed blob ID) omits one, so iOS AVPlayer and
 * Android Media3 recognize the container format reliably.
 */
export function resolveStagedAudioFileName(
  fileName: string,
  mimeType: string | null | undefined,
): string {
  const trimmed = fileName.trim() || "audio";
  if (/\.[A-Za-z0-9]{2,5}$/u.test(trimmed)) {
    return trimmed;
  }
  const baseMime = mimeType?.split(";")[0]?.trim().toLowerCase() ?? "";
  const extension = MIME_AUDIO_EXTENSIONS[baseMime];
  return extension ? `${trimmed}${extension}` : trimmed;
}

function finiteNonNegative(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Parses a raw state payload from the native iOS/Android BackgroundAudio plugin
 * into a closed {@link BackgroundAudioSnapshot}, or `null` if malformed.
 */
export function parseNativeBackgroundAudioSnapshot(
  payload: NativeBackgroundAudioStatePayload | null | undefined,
): BackgroundAudioSnapshot | null {
  if (!payload || typeof payload !== "object") {
    return null;
  }
  const status = payload.status;
  if (status === "idle") {
    return { status: "idle" };
  }
  const trackId = nonEmptyString(payload.trackId);
  const title = typeof payload.title === "string" ? payload.title : "";
  if (!trackId) {
    return null;
  }
  const durationSeconds = finiteNonNegative(payload.durationSeconds);
  const positionSeconds = finiteNonNegative(payload.positionSeconds) ?? 0;
  switch (status) {
    case "loading":
      return { status: "loading", title, trackId };
    case "playing":
      return {
        durationSeconds,
        positionSeconds,
        status: "playing",
        title,
        trackId,
      };
    case "paused":
      return {
        durationSeconds,
        positionSeconds,
        status: "paused",
        title,
        trackId,
      };
    case "ended":
      return { durationSeconds, status: "ended", title, trackId };
    case "error": {
      const message =
        nonEmptyString(payload.message) ?? "Audio playback failed.";
      return { message, status: "error", title, trackId };
    }
    default:
      return null;
  }
}

function ownedCachePath(state: CapacitorBackgroundAudioState): string | null {
  return state.cacheOwnership.kind === "owned"
    ? state.cacheOwnership.path
    : null;
}

function ownedCachePaths(state: CapacitorBackgroundAudioState): string[] {
  const path = ownedCachePath(state);
  return path ? [path] : [];
}

function uniquePaths(paths: ReadonlyArray<string | null>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const path of paths) {
    if (path && !seen.has(path)) {
      seen.add(path);
      result.push(path);
    }
  }
  return result;
}

function handleStartupAdopted(
  state: CapacitorBackgroundAudioState,
  event: Extract<CapacitorBackgroundAudioEvent, { type: "startup-adopted" }>,
): CapacitorBackgroundAudioTransition {
  const cacheOwnership: CapacitorBackgroundAudioCacheOwnership =
    state.cacheOwnership.kind === "none"
      ? { kind: "unowned" }
      : state.cacheOwnership;
  const canAdoptSnapshot =
    event.adoptSnapshot &&
    state.requestId === 0 &&
    state.lifecycle.kind === "ready";
  return {
    pathsToDelete: [],
    state: {
      ...state,
      cacheOwnership,
      snapshot: canAdoptSnapshot ? event.snapshot : state.snapshot,
    },
  };
}

function handleHandoffStarted(
  state: CapacitorBackgroundAudioState,
  event: Extract<CapacitorBackgroundAudioEvent, { type: "handoff-started" }>,
): CapacitorBackgroundAudioTransition {
  if (
    event.requestId !== state.requestId ||
    state.lifecycle.kind !== "loading-local"
  ) {
    return { pathsToDelete: [], state };
  }
  return {
    pathsToDelete: [],
    state: { ...state, lifecycle: { kind: "ready" } },
  };
}

function handleHandoffSucceeded(
  state: CapacitorBackgroundAudioState,
  event: Extract<CapacitorBackgroundAudioEvent, { type: "handoff-succeeded" }>,
): CapacitorBackgroundAudioTransition {
  if (event.requestId !== state.requestId) {
    return { pathsToDelete: [event.cachePath], state };
  }
  const effectiveSnapshot =
    event.snapshot.status === "loading" &&
    state.snapshot.status !== "idle" &&
    state.snapshot.status !== "loading" &&
    state.snapshot.trackId === event.snapshot.trackId
      ? state.snapshot
      : event.snapshot;
  const activePath = ownedCachePath(state);
  const terminal =
    effectiveSnapshot.status === "idle" || effectiveSnapshot.status === "error";
  if (terminal) {
    return {
      pathsToDelete: uniquePaths([activePath, event.cachePath]),
      state: {
        cacheOwnership:
          state.cacheOwnership.kind === "unowned"
            ? { kind: "unowned" }
            : { kind: "none" },
        lifecycle: { kind: "ready" },
        requestId: state.requestId,
        snapshot: effectiveSnapshot,
      },
    };
  }
  const previous =
    activePath && activePath !== event.cachePath ? [activePath] : [];
  return {
    pathsToDelete: previous,
    state: {
      cacheOwnership: { kind: "owned", path: event.cachePath },
      lifecycle: { kind: "ready" },
      requestId: state.requestId,
      snapshot: effectiveSnapshot,
    },
  };
}

function handleLoadFailed(
  state: CapacitorBackgroundAudioState,
  event: Extract<CapacitorBackgroundAudioEvent, { type: "load-failed" }>,
): CapacitorBackgroundAudioTransition {
  if (event.requestId !== state.requestId) {
    return { pathsToDelete: uniquePaths([event.stagedPath]), state };
  }
  const hadActiveCache = state.cacheOwnership.kind !== "none";
  const lifecycle: CapacitorBackgroundAudioLifecycle = hadActiveCache
    ? { kind: "stopping", requestId: state.requestId }
    : { kind: "ready" };
  return {
    pathsToDelete: uniquePaths([ownedCachePath(state), event.stagedPath]),
    state: {
      cacheOwnership:
        state.cacheOwnership.kind === "unowned"
          ? { kind: "unowned" }
          : { kind: "none" },
      lifecycle,
      requestId: state.requestId,
      snapshot: {
        message: event.message,
        status: "error",
        title: event.title,
        trackId: event.trackId,
      },
    },
  };
}

function handleNativeState(
  state: CapacitorBackgroundAudioState,
  snapshot: BackgroundAudioSnapshot,
): CapacitorBackgroundAudioTransition {
  if (
    state.lifecycle.kind === "stopping" ||
    state.lifecycle.kind === "loading-local"
  ) {
    return { pathsToDelete: [], state };
  }
  const isStaleWhileLoading =
    state.snapshot.status === "loading" &&
    (snapshot.status === "idle" || snapshot.trackId !== state.snapshot.trackId);
  if (isStaleWhileLoading) {
    return { pathsToDelete: [], state };
  }
  if (snapshot.status === "idle" || snapshot.status === "error") {
    return {
      pathsToDelete: ownedCachePaths(state),
      state: {
        // Keep `unowned` until the prefix sweep completes so no concurrent load
        // can stage a new cache file underneath an in-flight prefix sweep.
        cacheOwnership:
          state.cacheOwnership.kind === "unowned"
            ? { kind: "unowned" }
            : { kind: "none" },
        lifecycle: { kind: "ready" },
        requestId: state.requestId,
        snapshot,
      },
    };
  }
  return {
    pathsToDelete: [],
    state: { ...state, snapshot },
  };
}

function handleStopSettled(
  state: CapacitorBackgroundAudioState,
  event: Extract<CapacitorBackgroundAudioEvent, { type: "stop-settled" }>,
): CapacitorBackgroundAudioTransition {
  if (
    state.lifecycle.kind === "stopping" &&
    state.lifecycle.requestId === event.requestId
  ) {
    return {
      pathsToDelete: [],
      state: { ...state, lifecycle: { kind: "ready" } },
    };
  }
  return { pathsToDelete: [], state };
}

/**
 * Pure transition for the Capacitor background audio host adapter.
 * Async load and stop operations carry a monotonic `requestId`, an explicit
 * lifecycle barrier, and closed cache ownership (`none | owned | unowned`) so
 * superseded loads and in-flight native ticks cannot resurrect stale playback
 * state and prefix sweeps never race with newly staged files.
 */
export function transitionCapacitorBackgroundAudio(
  state: CapacitorBackgroundAudioState,
  event: CapacitorBackgroundAudioEvent,
): CapacitorBackgroundAudioTransition {
  switch (event.type) {
    case "startup-adopted":
      return handleStartupAdopted(state, event);
    case "load-started":
      return {
        pathsToDelete: [],
        state: {
          cacheOwnership: state.cacheOwnership,
          lifecycle: { kind: "loading-local", requestId: event.requestId },
          requestId: event.requestId,
          snapshot: {
            status: "loading",
            title: event.title,
            trackId: event.trackId,
          },
        },
      };
    case "handoff-started":
      return handleHandoffStarted(state, event);
    case "handoff-succeeded":
      return handleHandoffSucceeded(state, event);
    case "load-failed":
      return handleLoadFailed(state, event);
    case "native-state":
      return handleNativeState(state, event.snapshot);
    case "stop-requested": {
      const nextRequestId = state.requestId + 1;
      return {
        pathsToDelete: ownedCachePaths(state),
        state: {
          cacheOwnership:
            state.cacheOwnership.kind === "unowned"
              ? { kind: "unowned" }
              : { kind: "none" },
          lifecycle: { kind: "stopping", requestId: nextRequestId },
          requestId: nextRequestId,
          snapshot: { status: "idle" },
        },
      };
    }
    case "stop-settled":
      return handleStopSettled(state, event);
    case "unowned-swept":
      return state.cacheOwnership.kind === "unowned"
        ? {
            pathsToDelete: [],
            state: { ...state, cacheOwnership: { kind: "none" } },
          }
        : { pathsToDelete: [], state };
  }
}
