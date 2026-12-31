import { classNames } from "../../components/shared/classNames";
import type { BackgroundAudioTrack } from "../../host/BackgroundAudioPlayer";
import { useOptionalAppHostConfig } from "../../providers/host/AppHostConfigProvider";
import { BackgroundAudioControls } from "./BackgroundAudioControls";
import type { FilePreviewKind } from "./file/filePreviewKind";
import "./MediaPreview.css";

export type MediaPreviewKind = Extract<
  FilePreviewKind,
  "audio" | "image" | "video"
>;

export function MediaPreview(params: {
  audioTrack?: BackgroundAudioTrack | undefined;
  className?: string | undefined;
  kind: MediaPreviewKind;
  label: string;
  url: string;
}) {
  const hostConfig = useOptionalAppHostConfig();
  const backgroundAudioPlayer = hostConfig?.backgroundAudioPlayer;

  if (params.kind === "audio" && params.audioTrack && backgroundAudioPlayer) {
    return (
      <BackgroundAudioControls
        className={params.className}
        label={params.label}
        player={backgroundAudioPlayer}
        track={params.audioTrack}
      />
    );
  }

  const className = classNames(
    "media-preview",
    `media-preview--${params.kind}`,
    params.className,
  );

  if (params.kind === "image") {
    return <img alt={params.label} className={className} src={params.url} />;
  }

  const Tag = params.kind;

  return (
    <Tag
      aria-label={params.label}
      className={className}
      controls
      preload="metadata"
      src={params.url}
    />
  );
}
