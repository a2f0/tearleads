import { afterEach, describe, expect, mock, test } from "bun:test";
import type { PluginListenerHandle } from "@capacitor/core";
import type { BackgroundAudioSnapshot } from "app/host/AppHostConfig";
import {
  createCapacitorBackgroundAudioPlayer,
  type NativeBackgroundAudioPlugin,
} from "./capacitorBackgroundAudio";
import type { NativeBackgroundAudioStatePayload } from "./capacitorBackgroundAudioMachine";

function createTestHarness() {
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

    await harness.player.loadAndPlay({
      fileName: "song-a.mp3",
      mimeType: "audio/mpeg",
      readBytes: async () => new Uint8Array([1, 2, 3]),
      title: "Song A",
      trackId: "track-a",
    });

    expect(harness.sweptPrefixes).toEqual(["bg_audio_"]);
    expect(harness.writtenFiles).toHaveLength(1);
    expect(harness.player.getSnapshot()).toEqual({
      durationSeconds: 90,
      positionSeconds: 0,
      status: "playing",
      title: "Song A",
      trackId: "track-a",
    });

    // Switching tracks deletes the prior staged decrypted file after handoff.
    await harness.player.loadAndPlay({
      fileName: "song-b.m4a",
      mimeType: "audio/mp4",
      readBytes: async () => new Uint8Array([4, 5, 6]),
      title: "Song B",
      trackId: "track-b",
    });
    const firstPath = harness.writtenFiles[0]?.path;
    const secondPath = harness.writtenFiles[1]?.path;
    expect(firstPath).toBeDefined();
    expect(secondPath).toBeDefined();
    expect(harness.deletedFiles).toEqual(firstPath ? [firstPath] : []);

    // Stopping stops native playback first and deletes the active staged file.
    await harness.player.stop();
    expect(harness.player.getSnapshot()).toEqual({ status: "idle" });
    expect(harness.deletedFiles).toEqual(
      firstPath && secondPath ? [firstPath, secondPath] : [],
    );
    expect(snapshots.length).toBeGreaterThanOrEqual(3);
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

    await harness.player.loadAndPlay({
      fileName: "broken.ogg",
      mimeType: "audio/ogg",
      readBytes: async () => new Uint8Array([1, 2]),
      title: "Broken",
      trackId: "track-broken",
    });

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

  test("receives native lock-screen state updates via listener", async () => {
    const harness = createTestHarness();
    const unsubscribe = harness.player.subscribe(() => undefined);

    await harness.player.loadAndPlay({
      fileName: "podcast.mp3",
      mimeType: "audio/mpeg",
      readBytes: async () => new Uint8Array([1, 2, 3]),
      title: "Episode 1",
      trackId: "track-ep1",
    });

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
