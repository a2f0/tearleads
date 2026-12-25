import type { BackgroundAudioPlayer } from "../../src/host/BackgroundAudioPlayer";

export function createStubBackgroundAudioPlayer(
  overrides: Partial<BackgroundAudioPlayer> = {},
): BackgroundAudioPlayer {
  return {
    getSnapshot: () => ({ status: "idle" }),
    loadAndPlay: async () => undefined,
    pause: async () => undefined,
    resume: async () => undefined,
    seek: async () => undefined,
    skipBy: async () => undefined,
    stop: async () => undefined,
    subscribe: () => () => undefined,
    ...overrides,
  };
}
