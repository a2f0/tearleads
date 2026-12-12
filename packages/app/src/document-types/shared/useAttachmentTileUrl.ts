import { useCachedThumbnailUrl } from "../../providers/sdk/thumbnails/useCachedThumbnailUrl";

/**
 * What an attachment tile shows: this device's cached thumbnail of the file
 * (an image, or a PDF's first page), else the original image the document
 * already read for its full-size preview. Thumbnails let a PDF, or an image
 * too large to preview automatically, show a picture instead of an icon.
 */
export function useAttachmentTileUrl(
  storageKey: string | undefined,
  originalUrl: string | undefined,
): string | undefined {
  return useCachedThumbnailUrl(storageKey ?? null, "large").url ?? originalUrl;
}
