import { afterEach, describe, expect, mock, test } from "bun:test";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import type {
  BackgroundAudioPlayer,
  BackgroundAudioSnapshot,
  BackgroundAudioTrack,
} from "../../host/BackgroundAudioPlayer";
import { AppHostConfigProvider } from "../../providers/host/AppHostConfigProvider";
import { MediaPreview } from "./MediaPreview";

afterEach(cleanup);

function createFakeAudioPlayer(
  initial: BackgroundAudioSnapshot = { status: "idle" },
) {
  let snapshot = initial;
  const listeners = new Set<(next: BackgroundAudioSnapshot) => void>();
  const setSnapshot = (next: BackgroundAudioSnapshot) => {
    act(() => {
      snapshot = next;
      for (const listener of listeners) {
        listener(snapshot);
      }
    });
  };
  const calls = {
    loadAndPlay: mock(async (_track: BackgroundAudioTrack) => undefined),
    pause: mock(async () => undefined),
    resume: mock(async () => undefined),
    seek: mock(async (_positionSeconds: number) => undefined),
    skipBy: mock(async (_deltaSeconds: number) => undefined),
    stop: mock(async () => undefined),
  };
  const player: BackgroundAudioPlayer = {
    getSnapshot: () => snapshot,
    loadAndPlay: calls.loadAndPlay,
    pause: calls.pause,
    resume: calls.resume,
    seek: calls.seek,
    skipBy: calls.skipBy,
    stop: calls.stop,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
  return { calls, player, setSnapshot };
}

function hostConfigWith(backgroundAudioPlayer?: BackgroundAudioPlayer) {
  return createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    backgroundAudioPlayer,
    wsUrl: "ws://localhost:3001/events",
  });
}

const sampleTrack: BackgroundAudioTrack = {
  fileName: "memo.mp3",
  mimeType: "audio/mpeg",
  readBytes: async () => new Uint8Array([1, 2, 3]),
  title: "Voice memo",
  trackId: "blob-audio-1",
};

describe("MediaPreview", () => {
  test("renders standard HTML audio element when host provides no background audio player", () => {
    const { container } = render(
      <AppHostConfigProvider value={hostConfigWith(undefined)}>
        <MediaPreview
          audioTrack={sampleTrack}
          kind="audio"
          label="Voice memo"
          url="blob:audio-1"
        />
      </AppHostConfigProvider>,
    );
    const audio = container.querySelector("audio");
    expect(audio).not.toBeNull();
    expect(audio?.getAttribute("src")).toBe("blob:audio-1");
  });

  test("uses host background audio controls for play, pause, seek, skip, and keeps playing across unmount", () => {
    const { calls, player, setSnapshot } = createFakeAudioPlayer();
    const { container, unmount } = render(
      <AppHostConfigProvider value={hostConfigWith(player)}>
        <MediaPreview
          audioTrack={sampleTrack}
          kind="audio"
          label="Voice memo"
          url="blob:audio-1"
        />
      </AppHostConfigProvider>,
    );

    expect(container.querySelector("audio")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Play Voice memo" }));
    expect(calls.loadAndPlay).toHaveBeenCalledTimes(1);
    expect(calls.loadAndPlay).toHaveBeenCalledWith(sampleTrack);

    setSnapshot({
      durationSeconds: 120,
      positionSeconds: 30,
      status: "playing",
      title: "Voice memo",
      trackId: "blob-audio-1",
    });

    fireEvent.click(screen.getByRole("button", { name: "Pause Voice memo" }));
    expect(calls.pause).toHaveBeenCalledTimes(1);

    fireEvent.click(
      screen.getByRole("button", { name: "Skip forward 15 seconds" }),
    );
    expect(calls.skipBy).toHaveBeenCalledWith(15);

    fireEvent.click(
      screen.getByRole("button", { name: "Skip back 15 seconds" }),
    );
    expect(calls.skipBy).toHaveBeenCalledWith(-15);

    fireEvent.change(screen.getByRole("slider", { name: "Seek Voice memo" }), {
      target: { value: "65" },
    });
    expect(calls.seek).toHaveBeenCalledWith(65);

    // Navigating away unmounts the view without stopping background audio.
    unmount();
    expect(calls.stop).not.toHaveBeenCalled();

    // Returning to the audio document reflects the live paused state and resumes.
    setSnapshot({
      durationSeconds: 120,
      positionSeconds: 65,
      status: "paused",
      title: "Voice memo",
      trackId: "blob-audio-1",
    });
    render(
      <AppHostConfigProvider value={hostConfigWith(player)}>
        <MediaPreview
          audioTrack={sampleTrack}
          kind="audio"
          label="Voice memo"
          url="blob:audio-1"
        />
      </AppHostConfigProvider>,
    );
    expect(screen.getByText("1:05 / 2:00")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Play Voice memo" }));
    expect(calls.resume).toHaveBeenCalledTimes(1);

    // After playback ends, tapping Play calls resume() to replay without re-decrypting.
    setSnapshot({
      durationSeconds: 120,
      status: "ended",
      title: "Voice memo",
      trackId: "blob-audio-1",
    });
    fireEvent.click(screen.getByRole("button", { name: "Play Voice memo" }));
    expect(calls.resume).toHaveBeenCalledTimes(2);
    expect(calls.loadAndPlay).toHaveBeenCalledTimes(1);
  });

  test("surfaces loading and playback error states clearly", () => {
    const { player, setSnapshot } = createFakeAudioPlayer({
      status: "loading",
      title: "Voice memo",
      trackId: "blob-audio-1",
    });
    render(
      <AppHostConfigProvider value={hostConfigWith(player)}>
        <MediaPreview
          audioTrack={sampleTrack}
          kind="audio"
          label="Voice memo"
          url="blob:audio-1"
        />
      </AppHostConfigProvider>,
    );
    expect(screen.getByRole("status").textContent).toBe("Preparing audio...");

    setSnapshot({
      message: "Unsupported audio codec.",
      status: "error",
      title: "Voice memo",
      trackId: "blob-audio-1",
    });
    expect(screen.getByRole("alert").textContent).toBe(
      "Unsupported audio codec.",
    );

    // Unknown duration still renders live elapsed time while keeping seek disabled.
    setSnapshot({
      durationSeconds: null,
      positionSeconds: 14,
      status: "playing",
      title: "Voice memo",
      trackId: "blob-audio-1",
    });
    expect(screen.getByText("0:14 / --:--")).toBeTruthy();
    const slider = screen.getByRole("slider", {
      name: "Seek Voice memo",
    }) as HTMLInputElement;
    expect(slider.disabled).toBe(true);
  });
});
