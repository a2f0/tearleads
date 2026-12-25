import type { BackgroundAudioSnapshot } from "app/host/AppHostConfig";

export interface NativeBackgroundAudioStatePayload {
  readonly durationSeconds?: unknown;
  readonly message?: unknown;
  readonly positionSeconds?: unknown;
  readonly status?: unknown;
  readonly title?: unknown;
  readonly trackId?: unknown;
}

export interface CapacitorBackgroundAudioState {
  readonly activeCachePath: string | null;
  readonly requestId: number;
  readonly snapshot: BackgroundAudioSnapshot;
}

export const INITIAL_CAPACITOR_BACKGROUND_AUDIO_STATE: CapacitorBackgroundAudioState =
  {
    activeCachePath: null,
    requestId: 0,
    snapshot: { status: "idle" },
  };

export type CapacitorBackgroundAudioEvent =
  | {
      readonly requestId: number;
      readonly title: string;
      readonly trackId: string;
      readonly type: "load-started";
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

function activeCachePaths(state: CapacitorBackgroundAudioState): string[] {
  return state.activeCachePath ? [state.activeCachePath] : [];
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
  const terminal =
    effectiveSnapshot.status === "idle" || effectiveSnapshot.status === "error";
  if (terminal) {
    return {
      pathsToDelete: uniquePaths([state.activeCachePath, event.cachePath]),
      state: {
        activeCachePath: null,
        requestId: state.requestId,
        snapshot: effectiveSnapshot,
      },
    };
  }
  const previous =
    state.activeCachePath && state.activeCachePath !== event.cachePath
      ? [state.activeCachePath]
      : [];
  return {
    pathsToDelete: previous,
    state: {
      activeCachePath: event.cachePath,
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
  return {
    pathsToDelete: uniquePaths([state.activeCachePath, event.stagedPath]),
    state: {
      activeCachePath: null,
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
  const isStaleWhileLoading =
    state.snapshot.status === "loading" &&
    (snapshot.status === "idle" || snapshot.trackId !== state.snapshot.trackId);
  if (isStaleWhileLoading) {
    return { pathsToDelete: [], state };
  }
  if (snapshot.status === "idle" || snapshot.status === "error") {
    return {
      pathsToDelete: activeCachePaths(state),
      state: { activeCachePath: null, requestId: state.requestId, snapshot },
    };
  }
  return {
    pathsToDelete: [],
    state: { ...state, snapshot },
  };
}

/**
 * Pure transition for the Capacitor background audio host adapter.
 * Async load operations carry a monotonic `requestId` so a superseded or
 * stopped load never takes over state and always schedules its staged decrypted
 * cache file for immediate deletion.
 */
export function transitionCapacitorBackgroundAudio(
  state: CapacitorBackgroundAudioState,
  event: CapacitorBackgroundAudioEvent,
): CapacitorBackgroundAudioTransition {
  switch (event.type) {
    case "load-started":
      return {
        pathsToDelete: [],
        state: {
          activeCachePath: state.activeCachePath,
          requestId: event.requestId,
          snapshot: {
            status: "loading",
            title: event.title,
            trackId: event.trackId,
          },
        },
      };
    case "handoff-succeeded":
      return handleHandoffSucceeded(state, event);
    case "load-failed":
      return handleLoadFailed(state, event);
    case "native-state":
      return handleNativeState(state, event.snapshot);
    case "stop-requested":
      return {
        pathsToDelete: activeCachePaths(state),
        state: {
          activeCachePath: null,
          requestId: state.requestId + 1,
          snapshot: { status: "idle" },
        },
      };
  }
}
