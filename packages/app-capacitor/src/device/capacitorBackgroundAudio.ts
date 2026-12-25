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
  private listenerInitialized = false;
  private readonly listeners = new Set<
    (snapshot: BackgroundAudioSnapshot) => void
  >();
  private readonly startupCleanup: Promise<void>;

  constructor(private readonly deps: CapacitorBackgroundAudioDeps) {
    this.startupCleanup = deps
      .deleteCacheFilesWithPrefix(AUDIO_CACHE_PREFIX)
      .catch(() => undefined);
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

    let stagedPath: string | null = null;
    let priorPaths: ReadonlyArray<string> = [];
    try {
      const bytes = await this.readTrackBytes(track, requestId);
      if (!bytes) {
        return;
      }
      const staged = await this.deps.writeCacheFile(
        { data: bytes, fileName: track.fileName },
        this.nextCachePrefix(),
      );
      stagedPath = staged.path;
      priorPaths = this.dispatch({
        cachePath: staged.path,
        requestId,
        type: "cache-staged",
      });
      if (this.state.requestId !== requestId) {
        this.cleanupPaths(priorPaths);
        return;
      }
      await this.handoffStagedTrack(track, staged, requestId, priorPaths);
    } catch (error) {
      this.cleanupPaths(priorPaths);
      this.failLoad(track, requestId, unknownFailureMessage(error), stagedPath);
    }
  }

  async pause(): Promise<void> {
    this.ensureNativeListener();
    this.applyNativePayload(await this.deps.plugin().pause());
  }

  async resume(): Promise<void> {
    this.ensureNativeListener();
    this.applyNativePayload(await this.deps.plugin().resume());
  }

  async seek(positionSeconds: number): Promise<void> {
    this.ensureNativeListener();
    const clamped = Number.isFinite(positionSeconds)
      ? Math.max(0, positionSeconds)
      : 0;
    this.applyNativePayload(
      await this.deps.plugin().seek({ positionSeconds: clamped }),
    );
  }

  async skipBy(deltaSeconds: number): Promise<void> {
    this.ensureNativeListener();
    if (!Number.isFinite(deltaSeconds) || deltaSeconds === 0) {
      return;
    }
    this.applyNativePayload(await this.deps.plugin().skipBy({ deltaSeconds }));
  }

  async stop(): Promise<void> {
    const toDelete = this.dispatch({ type: "stop-requested" });
    try {
      await this.deps.plugin().stop();
    } finally {
      this.cleanupPaths(toDelete);
    }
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
      this.failLoad(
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
    priorPaths: ReadonlyArray<string>,
  ): Promise<void> {
    const payload = await this.deps.plugin().loadAndPlay({
      fileUri: staged.uri,
      mimeType: track.mimeType ?? undefined,
      title: track.title,
      trackId: track.trackId,
    });
    this.cleanupPaths(priorPaths);
    if (this.state.requestId !== requestId) {
      if (this.state.snapshot.status === "idle") {
        await this.deps
          .plugin()
          .stop()
          .catch(() => undefined);
      }
      this.cleanupPaths([staged.path]);
      return;
    }
    this.applyNativePayload(payload);
  }

  private failLoad(
    track: BackgroundAudioTrack,
    requestId: number,
    message: string,
    stagedPath: string | null,
  ): void {
    const toDelete = this.dispatch({
      message,
      requestId,
      title: track.title,
      trackId: track.trackId,
      type: "load-failed",
    });
    this.cleanupPaths(toDelete);
    if (stagedPath && !toDelete.includes(stagedPath)) {
      this.cleanupPaths([stagedPath]);
    }
  }

  private nextCachePrefix(): string {
    this.cacheSequence += 1;
    return `${AUDIO_CACHE_PREFIX}${Date.now().toString(36)}_${this.cacheSequence.toString(36)}_`;
  }

  private cleanupPaths(paths: ReadonlyArray<string>): void {
    for (const path of paths) {
      void this.deps.deleteCacheFile(path).catch(() => undefined);
    }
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
    this.cleanupPaths(pathsToDelete);
  }

  private ensureNativeListener(): void {
    if (this.listenerInitialized) {
      return;
    }
    this.listenerInitialized = true;
    const plugin = this.deps.plugin();
    void plugin
      .addListener("stateChange", (payload) => {
        this.applyNativePayload(payload);
      })
      .catch(() => undefined);
    void plugin
      .getState()
      .then((payload) => {
        this.applyNativePayload(payload);
      })
      .catch(() => undefined);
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
