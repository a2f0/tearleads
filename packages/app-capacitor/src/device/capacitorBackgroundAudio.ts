import { Capacitor, type PluginListenerHandle } from "@capacitor/core";
import type {
  BackgroundAudioPlayer,
  BackgroundAudioSnapshot,
  BackgroundAudioTrack,
} from "app/host/AppHostConfig";
import {
  deleteCacheFile,
  deleteCacheFilesWithPrefix,
  writeCacheFile,
} from "../files/capacitorCacheFile";
import {
  type CapacitorBackgroundAudioEvent,
  type CapacitorBackgroundAudioState,
  INITIAL_CAPACITOR_BACKGROUND_AUDIO_STATE,
  type NativeBackgroundAudioStatePayload,
  parseNativeBackgroundAudioSnapshot,
  resolveStagedAudioFileName,
  transitionCapacitorBackgroundAudio,
} from "./capacitorBackgroundAudioMachine";

const AUDIO_CACHE_PREFIX = "bg_audio_";

/**
 * First-party Capacitor BackgroundAudio plugin backed by AVAudioSession /
 * AVPlayer + Now Playing on iOS and Media3 MediaSessionService on Android.
 */
export interface NativeBackgroundAudioPlugin {
  addListener(
    eventName: "stateChange",
    listenerFunc: (state: NativeBackgroundAudioStatePayload) => void,
  ): Promise<PluginListenerHandle>;
  getState(): Promise<NativeBackgroundAudioStatePayload>;
  loadAndPlay(options: {
    readonly fileUri: string;
    readonly mimeType?: string | undefined;
    readonly title: string;
    readonly trackId: string;
  }): Promise<NativeBackgroundAudioStatePayload>;
  pause(): Promise<NativeBackgroundAudioStatePayload>;
  resume(): Promise<NativeBackgroundAudioStatePayload>;
  seek(options: {
    readonly positionSeconds: number;
  }): Promise<NativeBackgroundAudioStatePayload>;
  skipBy(options: {
    readonly deltaSeconds: number;
  }): Promise<NativeBackgroundAudioStatePayload>;
  stop(): Promise<NativeBackgroundAudioStatePayload>;
}

export interface CapacitorBackgroundAudioDeps {
  readonly deleteCacheFile: (path: string) => Promise<void>;
  readonly deleteCacheFilesWithPrefix: (prefix: string) => Promise<void>;
  readonly plugin: () => NativeBackgroundAudioPlugin;
  readonly writeCacheFile: (
    request: { data: Uint8Array<ArrayBuffer>; fileName: string },
    prefix: string,
  ) => Promise<{ path: string; uri: string }>;
}

function unknownFailureMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return "Couldn't play this audio file.";
}

class CapacitorBackgroundAudioPlayerImpl implements BackgroundAudioPlayer {
  private state: CapacitorBackgroundAudioState =
    INITIAL_CAPACITOR_BACKGROUND_AUDIO_STATE;
  private cacheSequence = 0;
  private hasUnownedNativeCache = false;
  private listenerInitialized = false;
  private receivedNativeEvent = false;
  private nativeCommandQueue: Promise<void> = Promise.resolve();
  private readonly listeners = new Set<
    (snapshot: BackgroundAudioSnapshot) => void
  >();
  private readonly startupCleanup: Promise<void>;

  constructor(private readonly deps: CapacitorBackgroundAudioDeps) {
    this.startupCleanup = this.reconcileStartupCache();
  }

  getSnapshot = (): BackgroundAudioSnapshot => this.state.snapshot;

  subscribe = (
    listener: (snapshot: BackgroundAudioSnapshot) => void,
  ): (() => void) => {
    this.ensureNativeListener();
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  async loadAndPlay(track: BackgroundAudioTrack): Promise<void> {
    this.ensureNativeListener();
    const requestId = this.state.requestId + 1;
    this.dispatch({
      requestId,
      title: track.title,
      trackId: track.trackId,
      type: "load-started",
    });

    let staged: { readonly path: string; readonly uri: string } | null = null;
    try {
      const bytes = await this.readTrackBytes(track, requestId);
      if (!bytes) {
        return;
      }
      if (this.hasUnownedNativeCache) {
        await this.stopAndSweepUnownedNativeCache();
        if (this.state.requestId !== requestId) {
          return;
        }
      }
      const stagedFile = await this.deps.writeCacheFile(
        {
          data: bytes,
          fileName: resolveStagedAudioFileName(track.fileName, track.mimeType),
        },
        this.nextCachePrefix(),
      );
      staged = stagedFile;
      if (this.state.requestId !== requestId) {
        await this.cleanupPaths([stagedFile.path]);
        return;
      }
      await this.enqueueNative(() =>
        this.handoffStagedTrack(track, stagedFile, requestId),
      );
    } catch (error) {
      await this.failLoad(
        track,
        requestId,
        unknownFailureMessage(error),
        staged?.path ?? null,
      );
    }
  }

  pause(): Promise<void> {
    return this.runTrackedCommand((plugin) => plugin.pause());
  }

  resume(): Promise<void> {
    return this.runTrackedCommand((plugin) => plugin.resume());
  }

  seek(positionSeconds: number): Promise<void> {
    const clamped = Number.isFinite(positionSeconds)
      ? Math.max(0, positionSeconds)
      : 0;
    return this.runTrackedCommand((plugin) =>
      plugin.seek({ positionSeconds: clamped }),
    );
  }

  skipBy(deltaSeconds: number): Promise<void> {
    if (!Number.isFinite(deltaSeconds) || deltaSeconds === 0) {
      return Promise.resolve();
    }
    return this.runTrackedCommand((plugin) => plugin.skipBy({ deltaSeconds }));
  }

  async stop(): Promise<void> {
    const toDelete = this.dispatch({ type: "stop-requested" });
    const stopRequestId = this.state.requestId;
    await this.enqueueNative(async () => {
      await this.startupCleanup;
      try {
        await this.deps.plugin().stop();
      } finally {
        this.dispatch({ requestId: stopRequestId, type: "stop-settled" });
        await this.sweepUnownedPrefixIfFlagged();
        await this.cleanupPaths(toDelete);
      }
    });
  }

  private async reconcileStartupCache(): Promise<void> {
    const payload = await this.deps
      .plugin()
      .getState()
      .catch(() => null);
    const parsed = parseNativeBackgroundAudioSnapshot(payload);
    if (!parsed || parsed.status === "idle" || parsed.status === "error") {
      await this.deps
        .deleteCacheFilesWithPrefix(AUDIO_CACHE_PREFIX)
        .catch(() => undefined);
      return;
    }
    this.hasUnownedNativeCache = true;
    if (this.state.requestId === 0 && !this.receivedNativeEvent) {
      this.applyNativePayload(payload);
    }
  }

  private stopAndSweepUnownedNativeCache(): Promise<void> {
    return this.enqueueNative(async () => {
      if (!this.hasUnownedNativeCache) {
        return;
      }
      await this.deps
        .plugin()
        .stop()
        .catch(() => undefined);
      await this.sweepUnownedPrefixIfFlagged();
    });
  }

  private sweepUnownedNativeCacheIfIdle(): Promise<void> {
    return this.enqueueNative(async () => {
      if (
        !this.hasUnownedNativeCache ||
        this.state.lifecycle.kind !== "ready" ||
        this.state.activeCachePath !== null
      ) {
        return;
      }
      await this.sweepUnownedPrefixIfFlagged();
    });
  }

  private async sweepUnownedPrefixIfFlagged(): Promise<void> {
    if (!this.hasUnownedNativeCache) {
      return;
    }
    this.hasUnownedNativeCache = false;
    await this.deps
      .deleteCacheFilesWithPrefix(AUDIO_CACHE_PREFIX)
      .catch(() => undefined);
  }

  private runTrackedCommand(
    command: (
      plugin: NativeBackgroundAudioPlugin,
    ) => Promise<NativeBackgroundAudioStatePayload>,
  ): Promise<void> {
    this.ensureNativeListener();
    const requestId = this.state.requestId;
    return this.enqueueNative(async () => {
      if (this.state.requestId !== requestId) {
        return;
      }
      const payload = await command(this.deps.plugin());
      if (this.state.requestId === requestId) {
        this.applyNativePayload(payload);
      }
    });
  }

  private enqueueNative(operation: () => Promise<void>): Promise<void> {
    const run = this.nativeCommandQueue.then(operation, operation);
    this.nativeCommandQueue = run.catch(() => undefined);
    return run;
  }

  private async readTrackBytes(
    track: BackgroundAudioTrack,
    requestId: number,
  ): Promise<Uint8Array<ArrayBuffer> | null> {
    await this.startupCleanup;
    const bytes = await track.readBytes();
    if (this.state.requestId !== requestId) {
      return null;
    }
    if (!bytes || bytes.byteLength === 0) {
      await this.failLoad(
        track,
        requestId,
        "Audio bytes are unavailable on this device.",
        null,
      );
      return null;
    }
    return bytes;
  }

  private async handoffStagedTrack(
    track: BackgroundAudioTrack,
    staged: { readonly path: string; readonly uri: string },
    requestId: number,
  ): Promise<void> {
    if (this.state.requestId !== requestId) {
      await this.cleanupPaths([staged.path]);
      return;
    }
    this.dispatch({ requestId, type: "handoff-started" });
    const payload = await this.deps.plugin().loadAndPlay({
      fileUri: staged.uri,
      mimeType: track.mimeType ?? undefined,
      title: track.title,
      trackId: track.trackId,
    });
    if (this.state.requestId !== requestId) {
      // Stop native before deleting the staged file regardless of whether a
      // stop or a newer loadAndPlay superseded this request: the native queue
      // guarantees no newer load has reached native yet.
      await this.deps
        .plugin()
        .stop()
        .catch(() => undefined);
      await this.cleanupPaths([staged.path]);
      return;
    }
    const parsed = parseNativeBackgroundAudioSnapshot(payload) ?? {
      status: "loading" as const,
      title: track.title,
      trackId: track.trackId,
    };
    const toDelete = this.dispatch({
      cachePath: staged.path,
      requestId,
      snapshot: parsed,
      type: "handoff-succeeded",
    });
    await this.cleanupPaths(toDelete);
  }

  private async failLoad(
    track: BackgroundAudioTrack,
    requestId: number,
    message: string,
    stagedPath: string | null,
  ): Promise<void> {
    const isCurrent = this.state.requestId === requestId;
    const hadUnownedNative = isCurrent && this.hasUnownedNativeCache;
    const hadActiveNative =
      isCurrent && (this.state.activeCachePath !== null || hadUnownedNative);
    const toDelete = this.dispatch({
      hasUnownedNative: hadUnownedNative,
      message,
      requestId,
      stagedPath,
      title: track.title,
      trackId: track.trackId,
      type: "load-failed",
    });
    if (hadActiveNative) {
      await this.enqueueNative(async () => {
        try {
          // Always stop native before unlinking the previous track's file:
          // FIFO queueing guarantees no newer load has reached native yet.
          await this.deps
            .plugin()
            .stop()
            .catch(() => undefined);
        } finally {
          this.dispatch({ requestId, type: "stop-settled" });
          await this.sweepUnownedPrefixIfFlagged();
          await this.cleanupPaths(toDelete);
        }
      });
      return;
    }
    await this.cleanupPaths(toDelete);
  }

  private nextCachePrefix(): string {
    this.cacheSequence += 1;
    return `${AUDIO_CACHE_PREFIX}${Date.now().toString(36)}_${this.cacheSequence.toString(36)}_`;
  }

  private async cleanupPaths(paths: ReadonlyArray<string>): Promise<void> {
    if (paths.length === 0) {
      return;
    }
    await Promise.allSettled(
      paths.map((path) => this.deps.deleteCacheFile(path)),
    );
  }

  private dispatch(
    event: CapacitorBackgroundAudioEvent,
  ): ReadonlyArray<string> {
    const previousSnapshot = this.state.snapshot;
    const transition = transitionCapacitorBackgroundAudio(this.state, event);
    this.state = transition.state;
    if (this.state.snapshot !== previousSnapshot) {
      for (const listener of this.listeners) {
        listener(this.state.snapshot);
      }
    }
    return transition.pathsToDelete;
  }

  private applyNativePayload(
    payload: NativeBackgroundAudioStatePayload | null | undefined,
  ): void {
    const parsed = parseNativeBackgroundAudioSnapshot(payload);
    if (!parsed) {
      return;
    }
    const pathsToDelete = this.dispatch({
      snapshot: parsed,
      type: "native-state",
    });
    void this.cleanupPaths(pathsToDelete);
    if (
      this.hasUnownedNativeCache &&
      (parsed.status === "idle" || parsed.status === "error") &&
      this.state.lifecycle.kind === "ready" &&
      this.state.activeCachePath === null
    ) {
      void this.sweepUnownedNativeCacheIfIdle();
    }
  }

  private ensureNativeListener(): void {
    if (this.listenerInitialized) {
      return;
    }
    this.listenerInitialized = true;
    const plugin = this.deps.plugin();
    void plugin
      .addListener("stateChange", (payload) => {
        this.receivedNativeEvent = true;
        this.applyNativePayload(payload);
      })
      .catch(() => {
        this.listenerInitialized = false;
      });
  }
}

export function createCapacitorBackgroundAudioPlayer(
  deps: CapacitorBackgroundAudioDeps,
): BackgroundAudioPlayer {
  return new CapacitorBackgroundAudioPlayerImpl(deps);
}

let nativeBackgroundAudioPlugin: NativeBackgroundAudioPlugin | undefined;
let sharedNativeBackgroundAudioPlayer: BackgroundAudioPlayer | undefined;

/**
 * Process-wide Capacitor background audio player backed by the native
 * `BackgroundAudio` plugin and app-private cache staging.
 */
export function createNativeBackgroundAudioPlayer(): BackgroundAudioPlayer {
  sharedNativeBackgroundAudioPlayer ??= createCapacitorBackgroundAudioPlayer({
    deleteCacheFile,
    deleteCacheFilesWithPrefix,
    plugin: () => {
      nativeBackgroundAudioPlugin ??=
        Capacitor.registerPlugin<NativeBackgroundAudioPlugin>(
          "BackgroundAudio",
        );
      return nativeBackgroundAudioPlugin;
    },
    writeCacheFile,
  });
  return sharedNativeBackgroundAudioPlayer;
}
