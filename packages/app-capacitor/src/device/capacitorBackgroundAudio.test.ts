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

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function trackPayload(
  status: "playing" | "paused",
  trackId: string,
  title: string,
  positionSeconds = 0,
  durationSeconds = 90,
) {
  return { durationSeconds, positionSeconds, status, title, trackId };
}

function makeTrack(
  trackId: string,
  title: string,
  fileName: string,
  mimeType = "audio/mpeg",
  bytes: ReadonlyArray<number> | null = [1, 2, 3],
): BackgroundAudioTrack {
  return {
    fileName,
    mimeType,
    readBytes: async () => (bytes === null ? null : new Uint8Array(bytes)),
    title,
    trackId,
  };
}

function createTestHarness(options?: {
  deleteCacheFile?: (path: string) => Promise<void>;
  deleteCacheFilesWithPrefix?: (prefix: string) => Promise<void>;
  initialState?: NativeBackgroundAudioStatePayload;
  onDelete?: (path: string) => void;
  onWrite?: (path: string) => void;
}) {
  const deletedFiles: string[] = [];
  const sweptPrefixes: string[] = [];
  const writtenFiles: Array<{ path: string; uri: string }> = [];
  let listener: ((payload: NativeBackgroundAudioStatePayload) => void) | null =
    null;
  let statePayload: NativeBackgroundAudioStatePayload =
    options?.initialState ?? { status: "idle" };

  const plugin: NativeBackgroundAudioPlugin = {
    addListener: mock(async (_eventName, cb): Promise<PluginListenerHandle> => {
      listener = cb;
      return {
        remove: async () => {
          listener = null;
        },
      };
    }),
    getState: mock(async () => statePayload),
    loadAndPlay: mock(async (opts) => {
      statePayload = trackPayload("playing", opts.trackId, opts.title);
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
      if (options?.deleteCacheFile) {
        await options.deleteCacheFile(path);
      }
      deletedFiles.push(path);
      options?.onDelete?.(path);
    },
    deleteCacheFilesWithPrefix: async (prefix) => {
      if (options?.deleteCacheFilesWithPrefix) {
        await options.deleteCacheFilesWithPrefix(prefix);
      }
      sweptPrefixes.push(prefix);
    },
    plugin: () => plugin,
    writeCacheFile: async (request, prefix) => {
      fileSeq += 1;
      const path = `${prefix}${request.fileName}`;
      const entry = { path, uri: `file:///cache/${fileSeq}/${path}` };
      writtenFiles.push(entry);
      options?.onWrite?.(path);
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
    expect(harness.player.getSnapshot()).toEqual(
      trackPayload("playing", "track-a", "Song A", 0, 90),
    );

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
    const deleteEntered = deferred<void>();
    const allowDelete = deferred<void>();
    const harness = createTestHarness({
      deleteCacheFile: async () => {
        deleteEntered.resolve();
        await allowDelete.promise;
      },
    });

    await harness.player.loadAndPlay(
      makeTrack("a", "A", "a.mp3", "audio/mpeg", [1, 2]),
    );

    let stopSettled = false;
    const stopPromise = harness.player.stop().then(() => {
      stopSettled = true;
    });
    await deleteEntered.promise;
    expect(harness.deletedFiles).toEqual([]);
    expect(stopSettled).toBe(false);

    allowDelete.resolve();
    await stopPromise;
    expect(harness.deletedFiles).toHaveLength(1);
    expect(stopSettled).toBe(true);
  });

  test("ignores stale in-flight pause response that resolves after stop", async () => {
    const harness = createTestHarness();
    const pauseEntered = deferred<void>();
    const pauseResult = deferred<NativeBackgroundAudioStatePayload>();
    harness.plugin.pause = mock(() => {
      pauseEntered.resolve();
      return pauseResult.promise;
    });

    await harness.player.loadAndPlay(
      makeTrack("song-1", "Song", "song.mp3", "audio/mpeg", [1, 2]),
    );

    const pendingPause = harness.player.pause();
    await pauseEntered.promise;
    const pendingStop = harness.player.stop();
    pauseResult.resolve(trackPayload("paused", "song-1", "Song", 12, 90));
    await Promise.all([pendingPause, pendingStop]);

    expect(harness.player.getSnapshot()).toEqual({ status: "idle" });
  });

  test("ignores periodic native stateChange ticks arriving before native stop settles", async () => {
    const harness = createTestHarness();
    const unsubscribe = harness.player.subscribe(() => undefined);
    const stopEntered = deferred<void>();
    const stopResult = deferred<NativeBackgroundAudioStatePayload>();
    harness.plugin.stop = mock(() => {
      stopEntered.resolve();
      return stopResult.promise;
    });

    await harness.player.loadAndPlay(
      makeTrack("song-tick", "Tick", "tick.mp3"),
    );

    const stopPromise = harness.player.stop();
    await stopEntered.promise;
    harness.emitNativeState(trackPayload("playing", "song-tick", "Tick", 14));
    expect(harness.player.getSnapshot()).toEqual({ status: "idle" });

    stopResult.resolve({ status: "idle" });
    await stopPromise;
    expect(harness.player.getSnapshot()).toEqual({ status: "idle" });
    unsubscribe();
  });

  test("stops native before deleting staged file when a newer load supersedes in-flight handoff", async () => {
    const events: string[] = [];
    const harness = createTestHarness({
      onDelete: () => {
        events.push("delete-file");
      },
    });
    const firstEntered = deferred<void>();
    const firstResult = deferred<NativeBackgroundAudioStatePayload>();
    harness.plugin.loadAndPlay = mock(() => {
      firstEntered.resolve();
      return firstResult.promise;
    });
    const originalStop = harness.plugin.stop;
    harness.plugin.stop = mock(async () => {
      events.push("native-stop");
      return originalStop();
    });

    const firstLoad = harness.player.loadAndPlay(
      makeTrack("track-1", "First", "first.mp3"),
    );
    await firstEntered.promise;

    const secondLoad = harness.player.loadAndPlay(
      makeTrack("track-2", "Second", "second.mp3", "audio/mpeg", null),
    );

    firstResult.resolve(trackPayload("playing", "track-1", "First", 0, 60));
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
    const bytesDeferred = deferred<Uint8Array<ArrayBuffer>>();
    const pendingLoad = harness.player.loadAndPlay({
      fileName: "slow.mp3",
      mimeType: "audio/mpeg",
      readBytes: () => bytesDeferred.promise,
      title: "Slow track",
      trackId: "track-slow",
    });

    await harness.player.stop();
    bytesDeferred.resolve(new Uint8Array([9, 8, 7]));
    await pendingLoad;

    expect(harness.writtenFiles).toHaveLength(0);
    expect(harness.plugin.loadAndPlay).not.toHaveBeenCalled();
    expect(harness.player.getSnapshot()).toEqual({ status: "idle" });
  });

  test("stops previous active track and deletes staged files when next track fails", async () => {
    const harness = createTestHarness();
    await harness.player.loadAndPlay(
      makeTrack("track-good", "Good", "good.mp3", "audio/mpeg", [1, 2]),
    );
    const goodPath = harness.writtenFiles[0]?.path;
    expect(goodPath).toBeDefined();

    harness.plugin.loadAndPlay = mock(async () => {
      throw new Error("Decoder failed");
    });

    await harness.player.loadAndPlay(
      makeTrack("track-bad", "Bad", "bad.ogg", "audio/ogg", [3, 4]),
    );
    const badPath = harness.writtenFiles[1]?.path;
    expect(badPath).toBeDefined();
    expect(harness.plugin.stop).toHaveBeenCalledTimes(1);
    expect(harness.deletedFiles).toEqual(
      goodPath && badPath ? [goodPath, badPath] : [],
    );
    expect(harness.player.getSnapshot()).toEqual({
      message: "Decoder failed",
      status: "error",
      title: "Bad",
      trackId: "track-bad",
    });
  });

  test("receives native lock-screen state updates via listener", async () => {
    const harness = createTestHarness();
    const unsubscribe = harness.player.subscribe(() => undefined);

    await harness.player.loadAndPlay(
      makeTrack("track-ep1", "Episode 1", "podcast.mp3"),
    );

    harness.emitNativeState(
      trackPayload("paused", "track-ep1", "Episode 1", 45, 300),
    );
    expect(harness.player.getSnapshot()).toEqual(
      trackPayload("paused", "track-ep1", "Episode 1", 45, 300),
    );

    await harness.player.skipBy(15);
    expect(harness.player.getSnapshot()).toEqual(
      trackPayload("paused", "track-ep1", "Episode 1", 60, 300),
    );
    unsubscribe();
  });

  test("adopts live native playback on startup, listens without subscribe, and serializes sweep before new write", async () => {
    const events: string[] = [];
    const sweepEntered = deferred<void>();
    const allowSweep = deferred<void>();
    const livePayload = trackPayload(
      "playing",
      "track-live",
      "Surviving track",
      42,
      120,
    );
    const harness = createTestHarness({
      deleteCacheFilesWithPrefix: async () => {
        events.push("sweep-start");
        sweepEntered.resolve();
        await allowSweep.promise;
        events.push("sweep-end");
      },
      initialState: livePayload,
      onWrite: () => {
        events.push("write-new");
      },
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(harness.sweptPrefixes).toEqual([]);
    expect(harness.plugin.addListener).toHaveBeenCalledTimes(1);
    expect(harness.player.getSnapshot()).toEqual(livePayload);

    // Lock-screen error without any subscribe() still updates state and sweeps.
    harness.emitNativeState({
      message: "Audio lost",
      status: "error",
      title: "Surviving track",
      trackId: "track-live",
    });
    expect(harness.player.getSnapshot().status).toBe("error");
    await sweepEntered.promise;

    // A concurrent loadAndPlay must wait until the in-flight prefix sweep ends
    // before writing a new bg_audio_* file.
    const nextLoad = harness.player.loadAndPlay(
      makeTrack("track-next", "Next", "next.mp3"),
    );
    await Promise.resolve();
    await Promise.resolve();
    expect(events).toEqual(["sweep-start"]);

    allowSweep.resolve();
    await nextLoad;
    expect(events).toEqual(["sweep-start", "sweep-end", "write-new"]);
  });

  test("failLoad stops native before unlinking track 1 even when track 3 supersedes it", async () => {
    const events: string[] = [];
    const harness = createTestHarness({
      onDelete: () => {
        events.push("delete-file");
      },
    });
    await harness.player.loadAndPlay(makeTrack("t1", "One", "one.mp3"));

    const pauseEntered = deferred<void>();
    const pauseResult = deferred<NativeBackgroundAudioStatePayload>();
    harness.plugin.pause = mock(() => {
      pauseEntered.resolve();
      return pauseResult.promise;
    });
    const originalStop = harness.plugin.stop;
    harness.plugin.stop = mock(async () => {
      events.push("native-stop");
      return originalStop();
    });

    const pendingPause = harness.player.pause();
    await pauseEntered.promise;
    const secondLoad = harness.player.loadAndPlay(
      makeTrack("t2", "Two", "two.mp3", "audio/mpeg", null),
    );
    await Promise.resolve();
    await Promise.resolve();

    const thirdLoad = harness.player.loadAndPlay(
      makeTrack("t3", "Three", "three.mp3", "audio/mpeg", null),
    );
    pauseResult.resolve({ status: "paused", title: "One", trackId: "t1" });
    await Promise.all([pendingPause, secondLoad, thirdLoad]);

    expect(events).toEqual(["native-stop", "delete-file"]);
  });
});
