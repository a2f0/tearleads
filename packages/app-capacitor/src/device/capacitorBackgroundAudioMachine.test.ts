import { describe, expect, test } from "bun:test";
import {
  INITIAL_CAPACITOR_BACKGROUND_AUDIO_STATE,
  parseNativeBackgroundAudioSnapshot,
  resolveStagedAudioFileName,
  transitionCapacitorBackgroundAudio,
} from "./capacitorBackgroundAudioMachine";

describe("capacitorBackgroundAudioMachine", () => {
  test("parses valid payloads and rejects malformed ones", () => {
    expect(parseNativeBackgroundAudioSnapshot(null)).toBeNull();
    expect(parseNativeBackgroundAudioSnapshot({ status: "bogus" })).toBeNull();
    expect(
      parseNativeBackgroundAudioSnapshot({ status: "playing", trackId: "" }),
    ).toBeNull();
    expect(parseNativeBackgroundAudioSnapshot({ status: "idle" })).toEqual({
      status: "idle",
    });
    expect(
      parseNativeBackgroundAudioSnapshot({
        durationSeconds: 42,
        positionSeconds: 7.5,
        status: "paused",
        title: "Memo",
        trackId: "t1",
      }),
    ).toEqual({
      durationSeconds: 42,
      positionSeconds: 7.5,
      status: "paused",
      title: "Memo",
      trackId: "t1",
    });
  });

  test("appends a MIME-derived extension to extensionless blob names", () => {
    expect(resolveStagedAudioFileName("blob-123", "audio/mpeg")).toBe(
      "blob-123.mp3",
    );
    expect(
      resolveStagedAudioFileName("blob-123", "audio/mp4; codecs=mp4a"),
    ).toBe("blob-123.m4a");
    expect(resolveStagedAudioFileName("voice.wav", "audio/mpeg")).toBe(
      "voice.wav",
    );
  });

  test("schedules activeCachePath deletion on async native error state", () => {
    const started = transitionCapacitorBackgroundAudio(
      INITIAL_CAPACITOR_BACKGROUND_AUDIO_STATE,
      { requestId: 1, title: "Memo", trackId: "t1", type: "load-started" },
    ).state;
    const handedOff = transitionCapacitorBackgroundAudio(started, {
      cachePath: "bg_audio_1_memo.mp3",
      requestId: 1,
      snapshot: { status: "loading", title: "Memo", trackId: "t1" },
      type: "handoff-succeeded",
    }).state;
    const failed = transitionCapacitorBackgroundAudio(handedOff, {
      snapshot: {
        message: "Codec failed",
        status: "error",
        title: "Memo",
        trackId: "t1",
      },
      type: "native-state",
    });
    expect(failed.state.cacheOwnership).toEqual({ kind: "none" });
    expect(failed.pathsToDelete).toEqual(["bg_audio_1_memo.mp3"]);
  });

  test("preserves a fresher native playing or error event that arrived before handoff settled", () => {
    const started = transitionCapacitorBackgroundAudio(
      INITIAL_CAPACITOR_BACKGROUND_AUDIO_STATE,
      { requestId: 1, title: "Memo", trackId: "t1", type: "load-started" },
    ).state;
    const handoffStarted = transitionCapacitorBackgroundAudio(started, {
      requestId: 1,
      type: "handoff-started",
    }).state;
    const playingEarly = transitionCapacitorBackgroundAudio(handoffStarted, {
      snapshot: {
        durationSeconds: 30,
        positionSeconds: 1,
        status: "playing",
        title: "Memo",
        trackId: "t1",
      },
      type: "native-state",
    }).state;
    const handedOffPlaying = transitionCapacitorBackgroundAudio(playingEarly, {
      cachePath: "bg_audio_1_memo.mp3",
      requestId: 1,
      snapshot: { status: "loading", title: "Memo", trackId: "t1" },
      type: "handoff-succeeded",
    });
    expect(handedOffPlaying.state.snapshot.status).toBe("playing");
    expect(handedOffPlaying.state.cacheOwnership).toEqual({
      kind: "owned",
      path: "bg_audio_1_memo.mp3",
    });

    const erroredEarly = transitionCapacitorBackgroundAudio(handoffStarted, {
      snapshot: {
        message: "Unsupported",
        status: "error",
        title: "Memo",
        trackId: "t1",
      },
      type: "native-state",
    }).state;
    const handedOffError = transitionCapacitorBackgroundAudio(erroredEarly, {
      cachePath: "bg_audio_2_memo.mp3",
      requestId: 1,
      snapshot: { status: "loading", title: "Memo", trackId: "t1" },
      type: "handoff-succeeded",
    });
    expect(handedOffError.state.snapshot.status).toBe("error");
    expect(handedOffError.state.cacheOwnership).toEqual({ kind: "none" });
    expect(handedOffError.pathsToDelete).toEqual(["bg_audio_2_memo.mp3"]);
  });

  test("ignores periodic native ticks while stopping until stop settles", () => {
    const playing = transitionCapacitorBackgroundAudio(
      transitionCapacitorBackgroundAudio(
        INITIAL_CAPACITOR_BACKGROUND_AUDIO_STATE,
        { requestId: 1, title: "Memo", trackId: "t1", type: "load-started" },
      ).state,
      {
        cachePath: "bg_audio_1_memo.mp3",
        requestId: 1,
        snapshot: {
          durationSeconds: 60,
          positionSeconds: 10,
          status: "playing",
          title: "Memo",
          trackId: "t1",
        },
        type: "handoff-succeeded",
      },
    ).state;

    const stopping = transitionCapacitorBackgroundAudio(playing, {
      type: "stop-requested",
    });
    expect(stopping.state.snapshot).toEqual({ status: "idle" });
    expect(stopping.state.lifecycle).toEqual({
      kind: "stopping",
      requestId: 2,
    });

    const staleTick = transitionCapacitorBackgroundAudio(stopping.state, {
      snapshot: {
        durationSeconds: 60,
        positionSeconds: 10.5,
        status: "playing",
        title: "Memo",
        trackId: "t1",
      },
      type: "native-state",
    });
    expect(staleTick.state.snapshot).toEqual({ status: "idle" });

    const settled = transitionCapacitorBackgroundAudio(staleTick.state, {
      requestId: 2,
      type: "stop-settled",
    });
    expect(settled.state.lifecycle).toEqual({ kind: "ready" });
  });
});
