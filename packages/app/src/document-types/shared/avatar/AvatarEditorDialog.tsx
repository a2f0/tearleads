import {
  useCurrentWindow,
  useRoutedPaneOverlayHost,
} from "@tearleads/windowing";
import { type CSSProperties, useCallback, useId, useRef } from "react";
import { createPortal } from "react-dom";
import {
  MiniAppActions,
  MiniAppButton,
  MiniAppModalBackdrop,
  MiniAppModalPanel,
  MiniAppRange,
  MiniAppStatus,
  useModalEscapeAndFocusRestore,
} from "../../../components/mini-app/MiniAppLayout";
import {
  AVATAR_CROP_MAX_ZOOM,
  AVATAR_CROP_MIN_ZOOM,
  getAvatarImageLayout,
} from "./avatarCropGeometry";
import "./AvatarEditorDialog.css";
import { useAvatarCropEditorState } from "./useAvatarCropEditorState";

const AVATAR_EDITOR_VIEWPORT_SIZE = 260;

interface AvatarEditorViewportStyle extends CSSProperties {
  "--avatar-editor-size": string;
}

const AVATAR_EDITOR_VIEWPORT_STYLE: AvatarEditorViewportStyle = {
  "--avatar-editor-size": `${AVATAR_EDITOR_VIEWPORT_SIZE}px`,
};

const AVATAR_EDITOR_LABELS = {
  apply: "Apply",
  cancel: "Cancel",
  encodeError: "Failed to crop the avatar image.",
  hint: "Drag to position the image inside the circle. Zoom with the slider, mouse wheel, or a pinch.",
  readError: "Could not read the selected image.",
  zoom: "Zoom",
} as const;

function AvatarCropViewport({
  editor,
  hintId,
}: {
  editor: ReturnType<typeof useAvatarCropEditorState>;
  hintId: string;
}) {
  const layout = editor.imageSize
    ? getAvatarImageLayout(editor.imageSize, editor.view, editor.viewportSize)
    : null;

  return (
    <div
      aria-describedby={hintId}
      className="avatar-editor-viewport"
      ref={editor.viewportRef}
      style={AVATAR_EDITOR_VIEWPORT_STYLE}
      {...editor.pointerHandlers}
    >
      <img
        alt=""
        className="avatar-editor-image"
        draggable={false}
        onError={editor.handleImageError}
        onLoad={editor.handleImageLoad}
        ref={editor.imageRef}
        src={editor.sourceUrl}
        style={
          layout
            ? {
                height: layout.height,
                left: layout.left,
                top: layout.top,
                width: layout.width,
              }
            : { visibility: "hidden" }
        }
      />
      <div aria-hidden className="avatar-editor-mask" />
    </div>
  );
}

export function AvatarEditorDialog({
  onCancel,
  onConfirm,
  source,
  title,
}: {
  onCancel: () => void;
  onConfirm: (avatarBlob: Blob) => void;
  // The picked source image (e.g. the file-input File); never mutated.
  source: Blob;
  title: string;
}) {
  const editor = useAvatarCropEditorState(source, AVATAR_EDITOR_VIEWPORT_SIZE);
  const titleId = useId();
  const zoomInputId = useId();
  const hintId = useId();
  const cancelButtonRef = useRef<HTMLButtonElement>(null);
  const handleEscape = useCallback(() => {
    if (!editor.saving) {
      onCancel();
    }
  }, [editor.saving, onCancel]);
  useModalEscapeAndFocusRestore(handleEscape, cancelButtonRef);
  const error =
    editor.errorKind === "read"
      ? AVATAR_EDITOR_LABELS.readError
      : editor.errorKind === "encode"
        ? AVATAR_EDITOR_LABELS.encodeError
        : null;

  const currentWindow = useCurrentWindow();
  const routedPane = useRoutedPaneOverlayHost();
  const windowHost = currentWindow?.overlayHost ?? null;
  const portalHost = windowHost ?? routedPane.host;
  const layer = windowHost ? "section" : routedPane.host ? "raised" : "section";

  async function handleApply() {
    const avatarBlob = await editor.applyCrop();
    if (avatarBlob) {
      onConfirm(avatarBlob);
    }
  }

  const dialog = (
    <MiniAppModalBackdrop layer={layer} role="presentation">
      <MiniAppModalPanel
        aria-labelledby={titleId}
        aria-modal="true"
        role="dialog"
      >
        <h2 id={titleId}>{title}</h2>
        {error ? <MiniAppStatus tone="error">{error}</MiniAppStatus> : null}
        <AvatarCropViewport editor={editor} hintId={hintId} />
        <p className="avatar-editor-hint" id={hintId}>
          {AVATAR_EDITOR_LABELS.hint}
        </p>
        <div className="avatar-editor-zoom">
          <label htmlFor={zoomInputId}>{AVATAR_EDITOR_LABELS.zoom}</label>
          <MiniAppRange
            disabled={!editor.imageSize || editor.saving}
            id={zoomInputId}
            max={AVATAR_CROP_MAX_ZOOM}
            min={AVATAR_CROP_MIN_ZOOM}
            onChange={(event) =>
              editor.handleZoomChange(Number(event.target.value))
            }
            step={0.01}
            value={editor.view.zoom}
          />
        </div>
        <MiniAppActions>
          <MiniAppButton
            disabled={editor.saving}
            onClick={onCancel}
            ref={cancelButtonRef}
          >
            {AVATAR_EDITOR_LABELS.cancel}
          </MiniAppButton>
          <MiniAppButton
            disabled={!editor.imageSize}
            loading={editor.saving}
            onClick={() => {
              void handleApply();
            }}
          >
            {AVATAR_EDITOR_LABELS.apply}
          </MiniAppButton>
        </MiniAppActions>
      </MiniAppModalPanel>
    </MiniAppModalBackdrop>
  );

  // Portal out of inline-size query containers (e.g. structured property
  // sections and lead bands) so WebKit/Safari layout containment never traps
  // the takeover inside the avatar's card.
  return portalHost ? createPortal(dialog, portalHost) : dialog;
}
