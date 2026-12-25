import type {
  BackgroundAudioPlayer,
  BackgroundAudioSnapshot,
} from "../../src/host/BackgroundAudioPlayer";

const IDLE_SNAPSHOT: BackgroundAudioSnapshot = { status: "idle" };

export function createStubBackgroundAudioPlayer(
  overrides: Partial<BackgroundAudioPlayer> = {},
): BackgroundAudioPlayer {
  return {
    getSnapshot: () => IDLE_SNAPSHOT,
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
