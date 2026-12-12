import type { AvatarChoice } from "@tearleads/app-domain/document-types/shared/documentPhotos";
import type { DocumentAttachment } from "@tearleads/client-sdk";
import { useEffect, useMemo, useRef } from "react";
import type { IconGlyph } from "../../../components/icons/iconGlyph";
import { MiniAppSelectMenu } from "../../../components/mini-app/controls/MiniAppSelectMenu";
import {
  MiniAppImageViewer,
  MiniAppStatus,
} from "../../../components/mini-app/MiniAppLayout";
import { useAppHostConfig } from "../../../providers/host/AppHostConfigProvider";
import { AttachmentActionButton } from "../AttachmentActionButton";
import { AvatarEditorDialog } from "./AvatarEditorDialog";
import type { AvatarSource } from "./avatarPickerMachine";
import { DocumentAvatarImage } from "./DocumentAvatarImage";
import "./DocumentAvatarControl.css";
import { useAvatarPicker } from "./useAvatarPicker";

const AVATAR_LABELS = {
  altPrefix: "Avatar for",
  cameraError: "Could not capture a photo. Check camera access and try again.",
  choosePhoto: "Choose Photo",
  remove: "Remove Avatar",
  replace: "Replace Avatar",
  set: "Set Avatar",
  takePhoto: "Take Photo",
  view: "View Avatar",
} as const;

interface AvatarControlProps {
  avatarUrl: string | null | undefined;
  // The full-size photo the avatar was cropped from, once it has loaded. The
  // zoomed view shows it, and falls back to the avatar itself until then; a
  // photo over the automatic-preview size limit never loads here, so it
  // always zooms into the avatar.
  zoomUrl?: string | null | undefined;
  canEdit: boolean;
  displayName: string;
  hasAvatar: boolean;
  onApplyAvatar: (choice: Exclude<AvatarChoice, null>) => Promise<void> | void;
  onRemoveAvatar: () => void | Promise<void>;
  photos?: readonly DocumentAttachment[];
  photoUrls?: Readonly<Record<string, string | undefined>>;
  selectedSlotId?: string | undefined;
  onChoosePhoto?: (photo: DocumentAttachment) => Promise<AvatarSource | null>;
  fallbackIcon?: IconGlyph | undefined;
}

function AvatarPhotoSelect({
  photos,
  value,
  disabled,
  choose,
  photoUrls,
}: {
  photos: readonly DocumentAttachment[];
  value?: string | undefined;
  disabled: boolean;
  choose: (photo: DocumentAttachment) => void;
  photoUrls: Readonly<Record<string, string | undefined>> | undefined;
}) {
  return (
    <MiniAppSelectMenu
      ariaLabel="Avatar photo"
      placeholder="Choose from photos"
      portaled
      disabled={disabled}
      value={value ?? ""}
      options={photos.map((photo, index) => ({
        id: photo.slotId,
        label: `Photo ${index + 1} · ${photo.name}`,
        icon: photoUrls?.[photo.slotId] && (
          <img
            alt=""
            className="avatar-photo-option"
            src={photoUrls[photo.slotId]}
          />
        ),
      }))}
      onChange={(slotId) => {
        const photo = photos.find((item) => item.slotId === slotId);
        if (photo) choose(photo);
      }}
    />
  );
}

function croppedChoice(
  { blob, photo }: AvatarSource,
  crop: Blob,
): NonNullable<AvatarChoice> {
  if (photo)
    return {
      slotId: photo.slotId,
      crop: { bytes: crop, sourceDigest: photo.contentSha256 },
    };
  return {
    photo: {
      bytes: blob,
      mimeType: blob.type || "image/png",
      name: blob instanceof File ? blob.name : "Camera photo",
    },
    crop,
  };
}

function AvatarActions({
  hasAvatar,
  onRemoveAvatar,
  photos = [],
  photoUrls,
  selectedSlotId,
  onChoosePhoto,
  picker,
  editorTitle,
}: AvatarControlProps & {
  picker: ReturnType<typeof useAvatarPicker>;
  editorTitle: string;
}) {
  const { createScanner } = useAppHostConfig();
  const scanner = useMemo(() => createScanner?.(), [createScanner]);
  const { state, dispatch, load, save } = picker;
  const inputRef = useRef<HTMLInputElement>(null);
  const capturing = state.status === "loading";
  function capture() {
    if (!scanner || capturing) return;
    void load(async () => {
      const blob = await scanner.capturePhoto();
      return blob ? { blob } : null;
    }, AVATAR_LABELS.cameraError);
  }
  return (
    <>
      <div className="document-avatar-control-actions">
        {photos.length > 0 && onChoosePhoto && (
          <AvatarPhotoSelect
            photos={photos}
            photoUrls={photoUrls}
            value={selectedSlotId}
            disabled={capturing}
            choose={(photo) => {
              void load(
                () => onChoosePhoto(photo),
                "Could not load the selected photo.",
              );
            }}
          />
        )}
        {scanner ? (
          <AttachmentActionButton
            disabled={capturing}
            label={AVATAR_LABELS.takePhoto}
            onClick={capture}
          />
        ) : null}
        <AttachmentActionButton
          disabled={capturing}
          label={scanner ? AVATAR_LABELS.choosePhoto : editorTitle}
          onClick={() => inputRef.current?.click()}
        />
        {hasAvatar ? (
          <AttachmentActionButton
            label={AVATAR_LABELS.remove}
            disabled={capturing}
            onClick={() => save(onRemoveAvatar)}
          />
        ) : null}
      </div>
      <input
        disabled={capturing}
        accept="image/*"
        aria-label={scanner ? AVATAR_LABELS.choosePhoto : editorTitle}
        className="document-avatar-control-file-input"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) dispatch({ type: "pick", source: { blob: file } });
        }}
        ref={inputRef}
        type="file"
      />
    </>
  );
}

export function DocumentAvatarControl(props: AvatarControlProps) {
  const {
    avatarUrl,
    displayName,
    fallbackIcon,
    hasAvatar,
    canEdit,
    onApplyAvatar,
    zoomUrl,
  } = props;
  const picker = useAvatarPicker();
  const { state, dispatch, save } = picker;
  const editorTitle = hasAvatar ? AVATAR_LABELS.replace : AVATAR_LABELS.set;
  const alt = `${AVATAR_LABELS.altPrefix} ${displayName}`.trim();
  const viewerUrl = avatarUrl ? zoomUrl || avatarUrl : null;
  // A viewer left open on a removed avatar would otherwise reopen on the next.
  useEffect(() => {
    if (!viewerUrl) dispatch({ type: "avatar-removed" });
  }, [viewerUrl, dispatch]);
  const image = (
    <DocumentAvatarImage
      alt={alt}
      fallbackIcon={fallbackIcon}
      imageUrl={avatarUrl}
      size="large"
    />
  );
  return (
    <div className="document-avatar-control">
      {viewerUrl ? (
        <button
          aria-label={AVATAR_LABELS.view}
          className="document-avatar-control-zoom"
          disabled={state.status === "loading" || state.status === "editing"}
          onClick={() => dispatch({ type: "view" })}
          title={AVATAR_LABELS.view}
          type="button"
        >
          {image}
        </button>
      ) : (
        image
      )}
      {canEdit && (
        <AvatarActions {...props} picker={picker} editorTitle={editorTitle} />
      )}
      {state.status === "failed" ? (
        <MiniAppStatus role="alert" tone="error">
          {state.message}
        </MiniAppStatus>
      ) : null}
      {canEdit && state.status === "editing" ? (
        <AvatarEditorDialog
          onCancel={() => dispatch({ type: "close" })}
          onConfirm={(crop) =>
            save(() => onApplyAvatar(croppedChoice(state.source, crop)))
          }
          source={state.source.blob}
          title={editorTitle}
        />
      ) : null}
      {state.status === "viewing" && viewerUrl ? (
        // Keyed on the URL so a replaced photo starts a fresh viewer rather
        // than keeping the failed load of a revoked one.
        <MiniAppImageViewer
          key={viewerUrl}
          label={alt}
          onClose={() => dispatch({ type: "close" })}
          url={viewerUrl}
        />
      ) : null}
    </div>
  );
}
