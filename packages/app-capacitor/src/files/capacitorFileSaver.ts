import { Share } from "@capacitor/share";
import type {
  FileSaver,
  SaveFileRequest,
  SaveFileStreamOutcome,
  SaveFileStreamRequest,
} from "@tearleads/client-sdk";
import {
  deleteCacheFile,
  writeCacheFile,
  writeCacheFileStream,
} from "./capacitorCacheFile";

// Capacitor runs inside a WebView (iOS WKWebView / Android System WebView) that
// has no browser download destination, so the shared app's anchor-based saver
// clicks into the void. The native equivalent of a "download" is: write the
// bytes to a file the OS can reach (incrementally via writeFile + appendFile
// for chunked streams), then open the share sheet so the user routes it to
// Files/Photos, another app, AirDrop, etc. We stage the file in the app's
// cache (the OS may reclaim it, which is fine — it only has to survive the
// share) and clean it up afterwards.

// The user dismissing the share sheet rejects with a cancellation, which is a
// normal outcome for a download prompt, not a failure to surface.
function isShareCancellation(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.toLowerCase().includes("cancel");
}

async function shareAndCleanupCacheFile(
  fileName: string,
  staged: { readonly path: string; readonly uri: string },
): Promise<SaveFileStreamOutcome> {
  try {
    await Share.share({
      dialogTitle: `Save ${fileName}`,
      title: fileName,
      url: staged.uri,
    });
    return "saved";
  } catch (error) {
    if (isShareCancellation(error)) {
      return "cancelled";
    }
    throw error;
  } finally {
    // Best-effort cleanup so repeated downloads don't accumulate in the
    // cache. Share has resolved by now, so the staged copy has been
    // consumed; a failure here is not user-visible.
    void deleteCacheFile(staged.path).catch(() => undefined);
  }
}

export function createCapacitorFileSaver(): FileSaver {
  return {
    async saveFile(request: SaveFileRequest): Promise<void> {
      const staged = await writeCacheFile(request);
      await shareAndCleanupCacheFile(request.fileName, staged);
    },
    async saveFileStream(
      request: SaveFileStreamRequest,
    ): Promise<SaveFileStreamOutcome> {
      const staged = await writeCacheFileStream(request);
      return shareAndCleanupCacheFile(request.fileName, staged);
    },
  };
}
