import {
  PauseIcon,
  PlayIcon,
  SkipBackIcon,
  SkipForwardIcon,
} from "../../components/icons/themedIcons";
import { classNames } from "../../components/shared/classNames";
import {
  type BackgroundAudioPlayer,
  type BackgroundAudioSnapshot,
  type BackgroundAudioTrack,
  formatAudioPlaybackTime,
} from "../../host/BackgroundAudioPlayer";
import { useTearleadsExternalStoreSnapshot } from "../../providers/sdk/useTearleadsSubscription";

const SKIP_DELTA_SECONDS = 15;

interface TrackPlaybackMetrics {
  readonly canSeek: boolean;
  readonly clampedPosition: number;
  readonly durationSeconds: number | null;
  readonly errorMessage: string | null;
  readonly isActive: boolean;
  readonly isLoading: boolean;
  readonly isPlaying: boolean;
}

function buildSeekMetrics(
  rawPosition: number,
  durationSeconds: number | null,
): { readonly canSeek: boolean; readonly clampedPosition: number } {
  const safePosition =
    Number.isFinite(rawPosition) && rawPosition > 0 ? rawPosition : 0;
  if (
    durationSeconds === null ||
    !Number.isFinite(durationSeconds) ||
    durationSeconds <= 0
  ) {
    return { canSeek: false, clampedPosition: safePosition };
  }
  return {
    canSeek: true,
    clampedPosition: Math.min(safePosition, durationSeconds),
  };
}

const INACTIVE_TRACK_METRICS: TrackPlaybackMetrics = {
  canSeek: false,
  clampedPosition: 0,
  durationSeconds: null,
  errorMessage: null,
  isActive: false,
  isLoading: false,
  isPlaying: false,
};

function readTrackMetrics(
  snapshot: BackgroundAudioSnapshot,
  trackId: string,
): TrackPlaybackMetrics {
  if (snapshot.status === "idle" || snapshot.trackId !== trackId) {
    return INACTIVE_TRACK_METRICS;
  }
  switch (snapshot.status) {
    case "loading":
      return { ...INACTIVE_TRACK_METRICS, isActive: true, isLoading: true };
    case "error":
      return {
        ...INACTIVE_TRACK_METRICS,
        errorMessage: snapshot.message,
        isActive: true,
      };
    case "ended":
      return {
        ...INACTIVE_TRACK_METRICS,
        ...buildSeekMetrics(
          snapshot.durationSeconds ?? 0,
          snapshot.durationSeconds,
        ),
        durationSeconds: snapshot.durationSeconds,
        isActive: true,
      };
    case "playing":
    case "paused":
      return {
        ...INACTIVE_TRACK_METRICS,
        ...buildSeekMetrics(snapshot.positionSeconds, snapshot.durationSeconds),
        durationSeconds: snapshot.durationSeconds,
        isActive: true,
        isPlaying: snapshot.status === "playing",
      };
  }
}

function AudioStatusNotice(params: {
  readonly errorMessage: string | null;
  readonly isLoading: boolean;
}) {
  if (params.isLoading) {
    return (
      <p className="media-preview-audio-status" role="status">
        Preparing audio...
      </p>
    );
  }
  if (params.errorMessage) {
    return (
      <p
        className="media-preview-audio-status media-preview-audio-status--error"
        role="alert"
      >
        {params.errorMessage}
      </p>
    );
  }
  return null;
}

function AudioTransportBar(params: {
  readonly label: string;
  readonly metrics: TrackPlaybackMetrics;
  readonly onSeek: (seconds: number) => void;
  readonly onSkip: (deltaSeconds: number) => void;
  readonly onTogglePlay: () => void;
}) {
  const { label, metrics, onSeek, onSkip, onTogglePlay } = params;
  const playLabel = metrics.isPlaying
    ? `Pause ${label}`
    : metrics.isLoading
      ? `Loading ${label}`
      : `Play ${label}`;

  return (
    <div className="media-preview-audio-controls">
      <button
        aria-label={playLabel}
        className="icon-button media-preview-audio-button media-preview-audio-button--primary"
        disabled={metrics.isLoading}
        onClick={onTogglePlay}
        type="button"
      >
        {metrics.isPlaying ? <PauseIcon size={18} /> : <PlayIcon size={18} />}
      </button>
      <button
        aria-label={`Skip back ${SKIP_DELTA_SECONDS} seconds`}
        className="icon-button media-preview-audio-button"
        disabled={!metrics.canSeek}
        onClick={() => onSkip(-SKIP_DELTA_SECONDS)}
        type="button"
      >
        <SkipBackIcon size={18} />
      </button>
      <input
        aria-label={`Seek ${label}`}
        className="media-preview-audio-scrubber"
        disabled={!metrics.canSeek}
        max={
          metrics.canSeek && metrics.durationSeconds !== null
            ? metrics.durationSeconds
            : 1
        }
        min={0}
        onChange={(event) => {
          const nextSeconds = Number(event.currentTarget.value);
          if (Number.isFinite(nextSeconds)) {
            onSeek(nextSeconds);
          }
        }}
        step={0.5}
        type="range"
        value={metrics.canSeek ? metrics.clampedPosition : 0}
      />
      <button
        aria-label={`Skip forward ${SKIP_DELTA_SECONDS} seconds`}
        className="icon-button media-preview-audio-button"
        disabled={!metrics.canSeek}
        onClick={() => onSkip(SKIP_DELTA_SECONDS)}
        type="button"
      >
        <SkipForwardIcon size={18} />
      </button>
      <span className="media-preview-audio-time">
        {formatAudioPlaybackTime(metrics.clampedPosition)}
        {" / "}
        {metrics.durationSeconds !== null
          ? formatAudioPlaybackTime(metrics.durationSeconds)
          : "--:--"}
      </span>
    </div>
  );
}

export function BackgroundAudioControls(params: {
  className?: string | undefined;
  label: string;
  player: BackgroundAudioPlayer;
  track: BackgroundAudioTrack;
}) {
  const { className, label, player, track } = params;
  const snapshot = useTearleadsExternalStoreSnapshot(player);
  const metrics = readTrackMetrics(snapshot, track.trackId);

  const handleTogglePlay = () => {
    if (metrics.isLoading) {
      return;
    }
    if (metrics.isPlaying) {
      void player.pause().catch(() => undefined);
      return;
    }
    if (
      metrics.isActive &&
      (snapshot.status === "paused" || snapshot.status === "ended")
    ) {
      void player.resume().catch(() => undefined);
      return;
    }
    void player.loadAndPlay(track).catch(() => undefined);
  };

  return (
    <section
      aria-label={label}
      className={classNames(
        "media-preview",
        "media-preview--audio",
        "media-preview-audio-player",
        className,
      )}
    >
      <AudioTransportBar
        label={label}
        metrics={metrics}
        onSeek={(seconds) => void player.seek(seconds).catch(() => undefined)}
        onSkip={(delta) => void player.skipBy(delta).catch(() => undefined)}
        onTogglePlay={handleTogglePlay}
      />
      <AudioStatusNotice
        errorMessage={metrics.errorMessage}
        isLoading={metrics.isLoading}
      />
    </section>
  );
}
