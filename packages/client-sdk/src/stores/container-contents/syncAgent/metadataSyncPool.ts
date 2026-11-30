/**
 * Folders whose metadata syncs at once: as many requests as the document
 * lanes and the destination prefetch keep in flight.
 */
const METADATA_SYNC_CONCURRENCY = 4;

/**
 * Syncs folders' metadata a few at a time, in the order given. Each folder's
 * metadata is its own document, so their syncs share the network instead of
 * each waiting for the one before. A failure, or a pass that is no longer
 * current, starts no further syncs; those in flight settle first. The first
 * failure is then thrown, and any later one is handed to `onLaterFailure`.
 */
export async function syncFoldersTogether<Folder>(input: {
  readonly folders: readonly Folder[];
  readonly isCurrent: () => boolean;
  readonly onLaterFailure: (error: unknown) => void;
  readonly sync: (folder: Folder) => Promise<void>;
}): Promise<void> {
  const pending = [...input.folders];
  let failure: { readonly error: unknown } | undefined;
  const syncNext = async (): Promise<void> => {
    for (
      let folder = pending.shift();
      folder !== undefined && !failure && input.isCurrent();
      folder = pending.shift()
    ) {
      try {
        await input.sync(folder);
      } catch (error) {
        if (failure) input.onLaterFailure(error);
        failure ??= { error };
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(METADATA_SYNC_CONCURRENCY, pending.length) },
      syncNext,
    ),
  );
  if (failure) throw failure.error;
}
