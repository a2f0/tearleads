import { classNames } from "../../components/shared/classNames";
import type { FilePreviewKind } from "./filePreviewKind";
import "./MediaPreview.css";

export type MediaPreviewKind = Extract<
  FilePreviewKind,
  "audio" | "image" | "video"
>;

export function MediaPreview(params: {
  className?: string | undefined;
  kind: MediaPreviewKind;
  label: string;
  url: string;
}) {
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
