import { unlink } from "node:fs/promises";
import { resolve } from "node:path";

export async function uploadNativeSentryMaps(
  directory: string,
  upload: () => Promise<number>,
): Promise<void> {
  try {
    // One sentry-cli run waits at most five minutes for Sentry to process the
    // bundle, and a slow queue can take longer. Run it once more while the maps
    // still exist; a failed release has to rebuild them.
    if ((await upload()) !== 0 && (await upload()) !== 0)
      throw new Error(
        "Native source map upload failed; release must not be packaged",
      );
  } finally {
    // Keep source out of a later manual cap sync, including after upload failure.
    for await (const path of new Bun.Glob("**/*.map").scan(directory)) {
      await unlink(resolve(directory, path));
    }
  }
}
