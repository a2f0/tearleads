/** An audio track whose decrypted bytes can be staged for native background playback. */
export interface BackgroundAudioTrack {
  readonly fileName: string;
  readonly mimeType?: string | null | undefined;
  readonly readBytes: () => Promise<Uint8Array<ArrayBuffer> | null>;
  readonly title: string;
  readonly trackId: string;
}

/** Closed playback state for the host's native background audio player. */
export type BackgroundAudioSnapshot =
  | { readonly status: "idle" }
  | {
      readonly status: "loading";
      readonly title: string;
      readonly trackId: string;
    }
  | {
      readonly durationSeconds: number | null;
      readonly positionSeconds: number;
      readonly status: "playing";
      readonly title: string;
      readonly trackId: string;
    }
  | {
      readonly durationSeconds: number | null;
      readonly positionSeconds: number;
      readonly status: "paused";
      readonly title: string;
      readonly trackId: string;
    }
  | {
      readonly durationSeconds: number | null;
      readonly status: "ended";
      readonly title: string;
      readonly trackId: string;
    }
  | {
      readonly message: string;
      readonly status: "error";
      readonly title: string;
      readonly trackId: string;
    };

/**
 * Native background audio playback capability (iOS AVAudioSession/AVPlayer +
 * Now Playing; Android Media3 MediaSessionService). Browser and desktop shells
 * omit it and keep the inline HTML `<audio>` element.
 */
export interface BackgroundAudioPlayer {
  getSnapshot(): BackgroundAudioSnapshot;
  loadAndPlay(track: BackgroundAudioTrack): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  seek(positionSeconds: number): Promise<void>;
  skipBy(deltaSeconds: number): Promise<void>;
  stop(): Promise<void>;
  subscribe(listener: (snapshot: BackgroundAudioSnapshot) => void): () => void;
}

/** Formats playback seconds as `m:ss` or `h:mm:ss`. */
export function formatAudioPlaybackTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return "0:00";
  }
  const totalSeconds = Math.floor(seconds);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const remainingSeconds = totalSeconds % 60;
  const paddedSeconds = String(remainingSeconds).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${paddedSeconds}`;
  }
  return `${minutes}:${paddedSeconds}`;
}
