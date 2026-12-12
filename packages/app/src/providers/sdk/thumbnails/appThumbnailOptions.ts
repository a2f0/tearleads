import type { TearleadsOptions } from "@tearleads/client-sdk";
import { createAppThumbnailRenderer } from "./appThumbnailRenderer";
import { loadThumbnailsEnabled } from "./thumbnailPreference";

/**
 * The client's thumbnail options: the app's renderer and the device's saved
 * choice. The choice applies before any database opens, so a device with
 * thumbnails off draws nothing while it loads.
 */
export function appThumbnailOptions(): Pick<
  TearleadsOptions,
  "thumbnailRenderer" | "thumbnailsEnabled"
> {
  return {
    thumbnailRenderer: createAppThumbnailRenderer(),
    thumbnailsEnabled: loadThumbnailsEnabled(),
  };
}
