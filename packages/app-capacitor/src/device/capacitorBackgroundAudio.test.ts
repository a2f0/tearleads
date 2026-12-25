import { afterEach, describe, expect, mock, test } from "bun:test";
import type { PluginListenerHandle } from "@capacitor/core";
import type {
  BackgroundAudioSnapshot,
  BackgroundAudioTrack,
} from "app/host/AppHostConfig";
import {
  createCapacitorBackgroundAudioPlayer,
  type NativeBackgroundAudioPlugin,
} from "./capacitorBackgroundAudio";
import type { NativeBackgroundAudioStatePayload } from "./capacitorBackgroundAudioMachine";

function makeTrack(
  trackId: string,
  title: string,
  fileName: string,
  mimeType = "audio/mpeg",
  bytes: ReadonlyArray<number> = [1, 2, 3],
): BackgroundAudioTrack {
  return {
    fileName,
    mimeType,
    readBytes: async () => new Uint8Array(bytes),
    title,
    trackId,
  };
}

function createTestHarness(onDelete?: (path: string) => void) {
  const deletedFiles: string[] = [];
  const sweptPrefixes: string[] = [];
  const writtenFiles: Array<{ path: string; uri: string }> = [];
  let listener: ((payload: NativeBackgroundAudioStatePayload) => void) | null =
    null;
  let statePayload: NativeBackgroundAudioStatePayload = { status: "idle" };

  const plugin: NativeBackgroundAudioPlugin = {
    addListener: mock(async (_eventName, cb) => {
      listener = cb;
      const handle: PluginListenerHandle = {
        remove: async () => {
          listener = null;
        },
      };
      return handle;
    }),
    getState: mock(async () => statePayload),
    loadAndPlay: mock(async (options) => {
      statePayload = {
        durationSeconds: 90,
        positionSeconds: 0,
        status: "playing",
        title: options.title,
        trackId: options.trackId,
      };
      return statePayload;
    }),
    pause: mock(async () => {
      statePayload = { ...statePayload, status: "paused" };
      return statePayload;
    }),
    resume: mock(async () => {
      statePayload = { ...statePayload, status: "playing" };
      return statePayload;
    }),
    seek: mock(async ({ positionSeconds }) => {
      statePayload = { ...statePayload, positionSeconds };
      return statePayload;
    }),
    skipBy: mock(async ({ deltaSeconds }) => {
      const current =
        typeof statePayload.positionSeconds === "number"
          ? statePayload.positionSeconds
          : 0;
      statePayload = {
        ...statePayload,
        positionSeconds: Math.max(0, current + deltaSeconds),
      };
      return statePayload;
    }),
    stop: mock(async () => {
      statePayload = { status: "idle" };
      return statePayload;
    }),
  };

  let fileSeq = 0;
  const player = createCapacitorBackgroundAudioPlayer({
    deleteCacheFile: async (path) => {
      deletedFiles.push(path);
      onDelete?.(path);
    },
    deleteCacheFilesWithPrefix: async (prefix) => {
      sweptPrefixes.push(prefix);
    },
    plugin: () => plugin,
    writeCacheFile: async (request, prefix) => {
      fileSeq += 1;
      const path = `${prefix}${request.fileName}`;
      const entry = { path, uri: `file:///cache/${fileSeq}/${path}` };
      writtenFiles.push(entry);
      return entry;
    },
  });

  return {
    deletedFiles,
    emitNativeState: (payload: NativeBackgroundAudioStatePayload) => {
      statePayload = payload;
      listener?.(payload);
    },
    player,
    plugin,
    sweptPrefixes,
    writtenFiles,
  };
}

afterEach(() => {
  mock.restore();
});

describe("capacitorBackgroundAudio", () => {
  test("sweeps orphaned audio cache files on startup and cleans staged file on stop and track switch", async () => {
    const harness = createTestHarness();
    const snapshots: BackgroundAudioSnapshot[] = [];
    const unsubscribe = harness.player.subscribe((next) => {
      snapshots.push(next);
    });

    await harness.player.loadAndPlay(
      makeTrack("track-a", "Song A", "song-a.mp3"),
    );

    expect(harness.sweptPrefixes).toEqual(["bg_audio_"]);
    expect(harness.writtenFiles).toHaveLength(1);
    expect(harness.player.getSnapshot()).toEqual({
      durationSeconds: 90,
      positionSeconds: 0,
      status: "playing",
      title: "Song A",
      trackId: "track-a",
    });

    await harness.player.loadAndPlay(
      makeTrack("track-b", "Song B", "unnamed-blob", "audio/mp4", [4, 5, 6]),
    );
    const firstPath = harness.writtenFiles[0]?.path;
    const secondPath = harness.writtenFiles[1]?.path;
    expect(firstPath).toBeDefined();
    expect(secondPath).toEndWith("unnamed-blob.m4a");
    expect(harness.deletedFiles).toEqual(firstPath ? [firstPath] : []);

    await harness.player.stop();
    expect(harness.player.getSnapshot()).toEqual({ status: "idle" });
    expect(harness.deletedFiles).toEqual(
      firstPath && secondPath ? [firstPath, secondPath] : [],
    );
    expect(snapshots.length).toBeGreaterThanOrEqual(3);
    unsubscribe();
  });

  test("awaits cache file deletion before stop resolves", async () => {
    let deleteResolved = false;
    let finishDelete!: () => void;
    const plugin: NativeBackgroundAudioPlugin = {
      addListener: mock(async () => ({ remove: async () => undefined })),
      getState: mock(async () => ({ status: "idle" })),
      loadAndPlay: mock(async ({ title, trackId }) => ({
        durationSeconds: 30,
        positionSeconds: 0,
        status: "playing",
        title,
        trackId,
      })),
      pause: mock(async () => ({ status: "idle" })),
      resume: mock(async () => ({ status: "idle" })),
      seek: mock(async () => ({ status: "idle" })),
      skipBy: mock(async () => ({ status: "idle" })),
      stop: mock(async () => ({ status: "idle" })),
    };
    const player = createCapacitorBackgroundAudioPlayer({
      deleteCacheFile: () =>
        new Promise<void>((resolve) => {
          finishDelete = () => {
            deleteResolved = true;
            resolve();
          };
        }),
      deleteCacheFilesWithPrefix: async () => undefined,
      plugin: () => plugin,
      writeCacheFile: async (req, prefix) => ({
        path: `${prefix}${req.fileName}`,
        uri: `file:///cache/${prefix}${req.fileName}`,
      }),
    });

    await player.loadAndPlay(
      makeTrack("a", "A", "a.mp3", "audio/mpeg", [1, 2]),
    );

    let stopSettled = false;
    const stopPromise = player.stop().then(() => {
      stopSettled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(deleteResolved).toBe(false);
    expect(stopSettled).toBe(false);

    finishDelete();
    await stopPromise;
    expect(deleteResolved).toBe(true);
    expect(stopSettled).toBe(true);
  });

  test("ignores stale in-flight pause response that resolves after stop", async () => {
    const harness = createTestHarness();
    let resolvePause!: (payload: NativeBackgroundAudioStatePayload) => void;
    harness.plugin.pause = mock(
      () =>
        new Promise<NativeBackgroundAudioStatePayload>((resolve) => {
          resolvePause = resolve;
        }),
    );

    await harness.player.loadAndPlay(
      makeTrack("song-1", "Song", "song.mp3", "audio/mpeg", [1, 2]),
    );

    const pendingPause = harness.player.pause();
    await Promise.resolve();
    const pendingStop = harness.player.stop();
    resolvePause({
      durationSeconds: 90,
      positionSeconds: 12,
      status: "paused",
      title: "Song",
      trackId: "song-1",
    });
    await Promise.all([pendingPause, pendingStop]);

    expect(harness.player.getSnapshot()).toEqual({ status: "idle" });
  });

  test("ignores periodic native stateChange ticks arriving before native stop settles", async () => {
    const harness = createTestHarness();
    const unsubscribe = harness.player.subscribe(() => undefined);
    let resolveStop!: (payload: NativeBackgroundAudioStatePayload) => void;
    harness.plugin.stop = mock(
      () =>
        new Promise<NativeBackgroundAudioStatePayload>((resolve) => {
          resolveStop = resolve;
        }),
    );

    await harness.player.loadAndPlay(
      makeTrack("song-tick", "Tick", "tick.mp3"),
    );

    const stopPromise = harness.player.stop();
    await Promise.resolve();
    harness.emitNativeState({
      durationSeconds: 90,
      positionSeconds: 14,
      status: "playing",
      title: "Tick",
      trackId: "song-tick",
    });
    expect(harness.player.getSnapshot()).toEqual({ status: "idle" });

    resolveStop({ status: "idle" });
    await stopPromise;
    expect(harness.player.getSnapshot()).toEqual({ status: "idle" });
    unsubscribe();
  });

  test("stops native before deleting staged file when a newer load supersedes in-flight handoff", async () => {
    const events: string[] = [];
    const harness = createTestHarness(() => {
      events.push("delete-file");
    });
    let markFirstLoadEntered!: () => void;
    const firstLoadEntered = new Promise<void>((resolve) => {
      markFirstLoadEntered = resolve;
    });
    let resolveFirstLoad!: (payload: NativeBackgroundAudioStatePayload) => void;
    harness.plugin.loadAndPlay = mock(
      () =>
        new Promise<NativeBackgroundAudioStatePayload>((resolve) => {
          resolveFirstLoad = resolve;
          markFirstLoadEntered();
        }),
    );
    const originalStop = harness.plugin.stop;
    harness.plugin.stop = mock(async () => {
      events.push("native-stop");
      return originalStop();
    });

    const firstLoad = harness.player.loadAndPlay(
      makeTrack("track-1", "First", "first.mp3"),
    );
    await firstLoadEntered;

    // Supersede track-1 while native loadAndPlay is still in flight; track-2
    // then fails reading bytes before reaching native.
    const secondLoad = harness.player.loadAndPlay({
      fileName: "second.mp3",
      mimeType: "audio/mpeg",
      readBytes: async () => null,
      title: "Second",
      trackId: "track-2",
    });

    resolveFirstLoad({
      durationSeconds: 60,
      positionSeconds: 0,
      status: "playing",
      title: "First",
      trackId: "track-1",
    });
    await Promise.all([firstLoad, secondLoad]);

    const firstPath = harness.writtenFiles[0]?.path;
    expect(firstPath).toBeDefined();
    expect(events).toEqual(["native-stop", "delete-file"]);
    expect(harness.deletedFiles).toEqual(firstPath ? [firstPath] : []);
    expect(harness.player.getSnapshot()).toEqual({
      message: "Audio bytes are unavailable on this device.",
      status: "error",
      title: "Second",
      trackId: "track-2",
    });
  });

  test("cleans up staged file on async native playback error", async () => {
    const harness = createTestHarness();
    const unsubscribe = harness.player.subscribe(() => undefined);

    await harness.player.loadAndPlay(
      makeTrack(
        "track-corrupt",
        "Corrupt",
        "corrupt.mp3",
        "audio/mpeg",
        [1, 2],
      ),
    );

    harness.emitNativeState({
      message: "Decode error",
      status: "error",
      title: "Corrupt",
      trackId: "track-corrupt",
    });

    const stagedPath = harness.writtenFiles[0]?.path;
    expect(stagedPath).toBeDefined();
    expect(harness.deletedFiles).toEqual(stagedPath ? [stagedPath] : []);
    expect(harness.player.getSnapshot()).toEqual({
      message: "Decode error",
      status: "error",
      title: "Corrupt",
      trackId: "track-corrupt",
    });
    unsubscribe();
  });

  test("cancels stale async load if stop is called while decrypting bytes", async () => {
    const harness = createTestHarness();
    let resolveBytes!: (bytes: Uint8Array<ArrayBuffer>) => void;
    const pendingLoad = harness.player.loadAndPlay({
      fileName: "slow.mp3",
      mimeType: "audio/mpeg",
      readBytes: () =>
        new Promise((resolve) => {
          resolveBytes = resolve;
        }),
      title: "Slow track",
      trackId: "track-slow",
    });

    await harness.player.stop();
    resolveBytes(new Uint8Array([9, 8, 7]));
    await pendingLoad;

    expect(harness.writtenFiles).toHaveLength(0);
    expect(harness.plugin.loadAndPlay).not.toHaveBeenCalled();
    expect(harness.player.getSnapshot()).toEqual({ status: "idle" });
  });

  test("cleans up staged file and records error state when native load fails", async () => {
    const harness = createTestHarness();
    harness.plugin.loadAndPlay = mock(async () => {
      throw new Error("Decoder failed");
    });

    await harness.player.loadAndPlay(
      makeTrack("track-broken", "Broken", "broken.ogg", "audio/ogg", [1, 2]),
    );

    expect(harness.writtenFiles).toHaveLength(1);
    const brokenPath = harness.writtenFiles[0]?.path;
    expect(brokenPath).toBeDefined();
    expect(harness.deletedFiles).toEqual(brokenPath ? [brokenPath] : []);
    expect(harness.player.getSnapshot()).toEqual({
      message: "Decoder failed",
      status: "error",
      title: "Broken",
      trackId: "track-broken",
    });
  });

  test("stops previous active track and deletes both files when next track fails", async () => {
    const harness = createTestHarness();
    await harness.player.loadAndPlay(
      makeTrack("track-good", "Good", "good.mp3", "audio/mpeg", [1, 2]),
    );
    const goodPath = harness.writtenFiles[0]?.path;
    expect(goodPath).toBeDefined();

    harness.plugin.loadAndPlay = mock(async () => {
      throw new Error("Bad second track");
    });

    await harness.player.loadAndPlay(
      makeTrack("track-bad", "Bad", "bad.mp3", "audio/mpeg", [3, 4]),
    );
    const badPath = harness.writtenFiles[1]?.path;
    expect(badPath).toBeDefined();
    expect(harness.plugin.stop).toHaveBeenCalledTimes(1);
    expect(harness.deletedFiles).toEqual(
      goodPath && badPath ? [goodPath, badPath] : [],
    );
  });

  test("receives native lock-screen state updates via listener", async () => {
    const harness = createTestHarness();
    const unsubscribe = harness.player.subscribe(() => undefined);

    await harness.player.loadAndPlay(
      makeTrack("track-ep1", "Episode 1", "podcast.mp3"),
    );

    harness.emitNativeState({
      durationSeconds: 300,
      positionSeconds: 45,
      status: "paused",
      title: "Episode 1",
      trackId: "track-ep1",
    });
    expect(harness.player.getSnapshot()).toEqual({
      durationSeconds: 300,
      positionSeconds: 45,
      status: "paused",
      title: "Episode 1",
      trackId: "track-ep1",
    });

    await harness.player.skipBy(15);
    expect(harness.player.getSnapshot()).toEqual({
      durationSeconds: 300,
      positionSeconds: 60,
      status: "paused",
      title: "Episode 1",
      trackId: "track-ep1",
    });

    unsubscribe();
  });
});
