import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { cleanup, render } from "@testing-library/react";
import { createHostConfigForTest } from "../../../test/helpers/testHostConfig";
import type { BackgroundAudioPlayer } from "../../host/BackgroundAudioPlayer";
import * as IdentityProviderModule from "../identity/IdentityProvider";
import { AppHostConfigProvider } from "./AppHostConfigProvider";
import { BackgroundAudioSessionReset } from "./BackgroundAudioSessionReset";

afterEach(() => {
  cleanup();
  mock.restore();
});

test("stops background audio when switching identities or signing out, not on initial sign-in", () => {
  const stop = mock(async () => undefined);
  const player: BackgroundAudioPlayer = {
    getSnapshot: () => ({ status: "idle" }),
    loadAndPlay: async () => undefined,
    pause: async () => undefined,
    resume: async () => undefined,
    seek: async () => undefined,
    skipBy: async () => undefined,
    stop,
    subscribe: () => () => undefined,
  };
  const hostConfig = createHostConfigForTest({
    apiBaseUrl: "http://localhost:3001",
    backgroundAudioPlayer: player,
    wsUrl: "ws://localhost:3001/events",
  });

  let signingFingerprint: string | null = null;
  spyOn(IdentityProviderModule, "useIdentity").mockImplementation(
    () =>
      ({
        signingFingerprint,
      }) as ReturnType<typeof IdentityProviderModule.useIdentity>,
  );

  const view = render(
    <AppHostConfigProvider value={hostConfig}>
      <BackgroundAudioSessionReset />
    </AppHostConfigProvider>,
  );
  expect(stop).not.toHaveBeenCalled();

  // Initial identity load (null -> fp-1) should not stop audio.
  signingFingerprint = "fp-1";
  view.rerender(
    <AppHostConfigProvider value={hostConfig}>
      <BackgroundAudioSessionReset />
    </AppHostConfigProvider>,
  );
  expect(stop).not.toHaveBeenCalled();

  // Switching to another identity stops playback immediately.
  signingFingerprint = "fp-2";
  view.rerender(
    <AppHostConfigProvider value={hostConfig}>
      <BackgroundAudioSessionReset />
    </AppHostConfigProvider>,
  );
  expect(stop).toHaveBeenCalledTimes(1);

  // Signing out (fp-2 -> null) also stops playback immediately.
  signingFingerprint = null;
  view.rerender(
    <AppHostConfigProvider value={hostConfig}>
      <BackgroundAudioSessionReset />
    </AppHostConfigProvider>,
  );
  expect(stop).toHaveBeenCalledTimes(2);
});
