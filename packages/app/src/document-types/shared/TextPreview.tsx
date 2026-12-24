import { MiniAppStatus } from "../../components/mini-app/MiniAppLayout";
import { classNames } from "../../components/shared/classNames";
import "./TextPreview.css";

const TEXT_PREVIEW_MAX_BYTES = 64 * 1024;

export interface TextPreviewContent {
  readonly text: string;
  readonly truncated: boolean;
}

/** The start of a text file, short enough to lay out at once. */
export function decodeTextPreview(
  bytes: Uint8Array<ArrayBuffer>,
): TextPreviewContent {
  return {
    text: new TextDecoder().decode(bytes.subarray(0, TEXT_PREVIEW_MAX_BYTES)),
    truncated: bytes.byteLength > TEXT_PREVIEW_MAX_BYTES,
  };
}

export function TextPreview(params: {
  className?: string | undefined;
  content: TextPreviewContent;
}) {
  const { className, content } = params;
  return (
    <div className={classNames("text-preview", className)}>
      <pre className="text-preview-content">{content.text}</pre>
      {content.truncated ? (
        <MiniAppStatus>Preview truncated.</MiniAppStatus>
      ) : null}
    </div>
  );
}
