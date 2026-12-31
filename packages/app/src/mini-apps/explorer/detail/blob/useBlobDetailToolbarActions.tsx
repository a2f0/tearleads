import type { BlobInfo } from "@tearleads/client-sdk";
import { useWindowTitleBarAction } from "@tearleads/windowing";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  ArrowsOutIcon,
  DownloadSimpleIcon,
} from "../../../../components/icons/themedIcons";
import { getFilePreviewKind } from "../../../../document-types/shared/file/filePreviewKind";
import type { BlobPreviewState } from "../../../shared/blob-pick/blob-list/blobPreview";
import { EXPLORER_LABELS } from "../../labels";

// Open sits left of Download, and both sit left of the hub's persistent Sync
// entry point (priority 50 — the toolbar orders highest priority first).
const BLOB_OPEN_ACTION_PRIORITY = 150;
const BLOB_DOWNLOAD_ACTION_PRIORITY = 140;

// Module-level icon elements: the title-bar registry compares registered
// actions structurally (Object.is per field), so stable icon elements keep
// unchanged actions from re-registering when the selected blob refreshes.
const BLOB_OPEN_ICON = <ArrowsOutIcon aria-hidden size={18} />;
const BLOB_DOWNLOAD_ICON = <DownloadSimpleIcon aria-hidden size={18} />;

/**
 * The blob detail screen's chrome: Open and Download, registered on the window
 * toolbar (and so on the routed shell's app bar too) rather than drawn inside
 * the panel, plus the full-screen viewer Open hands an image to.
 *
 * Opening an image used to mean `window.open` on a blob: URL, which a phone
 * either blocks or dumps into a bare browser tab. Images now open in-app
 * instead; everything else (PDFs, video, text) keeps the new-tab behavior, which
 * is still the only full-size viewer this app has for them. The inline preview
 * shows them in place.
 */
export function useBlobDetailToolbarActions(params: {
  blob: BlobInfo | null;
  onDownload: (blob: BlobInfo) => void;
  preview: BlobPreviewState;
}) {
  const { blob, onDownload } = params;
  const hasBlob = blob !== null;
  const blobRef = useRef(blob);
  useLayoutEffect(() => {
    blobRef.current = blob;
  }, [blob]);
  const previewUrl =
    params.preview.status === "ready" ? params.preview.url : null;
  const isImage = getFilePreviewKind(blob?.mimeType) === "image";
  const [openedUrl, setOpenedUrl] = useState<string | null>(null);
  // The viewer is tied to the exact URL it was opened with. Selecting another
  // blob (or reloading this one's preview) revokes that object URL, and matching
  // on it closes the viewer in the same beat rather than stranding a dead image
  // over the screen.
  const viewerUrl =
    openedUrl !== null && openedUrl === previewUrl ? openedUrl : null;

  const handleOpen = useCallback(() => {
    if (!previewUrl) {
      return;
    }
    if (isImage) {
      setOpenedUrl(previewUrl);
      return;
    }
    window.open(previewUrl, "_blank", "noopener,noreferrer");
  }, [isImage, previewUrl]);

  const handleDownload = useCallback(() => {
    const currentBlob = blobRef.current;
    if (currentBlob) {
      onDownload(currentBlob);
    }
  }, [onDownload]);

  const openAction = useMemo(
    () =>
      hasBlob
        ? {
            // Nothing to open until the preview has produced a URL: a blob whose
            // bytes are not on this device, or one too large to preview inline.
            disabled: previewUrl === null,
            icon: BLOB_OPEN_ICON,
            id: "explorer-blob-open",
            label: EXPLORER_LABELS.blobBrowserOpenBlobAction,
            onClick: handleOpen,
            priority: BLOB_OPEN_ACTION_PRIORITY,
          }
        : null,
    [handleOpen, hasBlob, previewUrl],
  );
  // Download reads the stored bytes directly, so it stays available even when
  // there is no preview to open.
  const downloadAction = useMemo(
    () =>
      hasBlob
        ? {
            icon: BLOB_DOWNLOAD_ICON,
            id: "explorer-blob-download",
            label: EXPLORER_LABELS.blobBrowserDownloadAction,
            onClick: handleDownload,
            priority: BLOB_DOWNLOAD_ACTION_PRIORITY,
          }
        : null,
    [handleDownload, hasBlob],
  );

  useWindowTitleBarAction(openAction);
  useWindowTitleBarAction(downloadAction);

  return {
    closeViewer: useCallback(() => setOpenedUrl(null), []),
    handleDownload,
    // The inline preview wires this to the picture itself, so tapping the image
    // is a way into the viewer alongside the toolbar's expand control. Null for
    // anything the viewer cannot show — audio and video own their own tap
    // (play/pause, scrub), and a blob with no local bytes has nothing to open.
    openImage: isImage && previewUrl !== null ? handleOpen : null,
    viewerUrl,
  };
}
