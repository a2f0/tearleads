import { spyOn } from "bun:test";
import type { RestoreList } from "./undoAfterEach";

/**
 * Collects what the page offers as a download until the test ends. Nothing is
 * saved, and no link is followed.
 */
export function recordDownloads(restores: RestoreList): Blob[] {
  const downloads: Blob[] = [];
  restores.push(
    spyOn(URL, "createObjectURL").mockImplementation((download) => {
      if (download instanceof Blob) downloads.push(download);
      return "blob:tearleads-test-download";
    }),
    spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined),
    spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(
      () => undefined,
    ),
  );
  return downloads;
}
