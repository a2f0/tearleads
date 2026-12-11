import type { Tearleads } from "@tearleads/client-sdk";

/** How many folders or notes the account creates at once. */
const CREATE_BATCH = 25;

/** Waits until `sdk` has finished the work its creates started. */
type WaitIdle = (sdk: Tearleads, timeoutMs?: number) => Promise<void>;

/**
 * Waits for every create in a batch, then fails with the first failure, so
 * none is still writing when the account closes.
 */
async function allSettled<T>(work: readonly Promise<T>[]): Promise<T[]> {
  const results = await Promise.allSettled(work);
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

/** Creates folders under the root, as the explorer does, until there are `count`. */
async function createFolders(
  sdk: Tearleads,
  rootId: string,
  folders: string[],
  count: number,
  waitIdle: WaitIdle,
): Promise<void> {
  const tree = sdk.deviceFirst.open().containerStore;
  while (folders.length < count) {
    const first = folders.length;
    const batch = Math.min(CREATE_BATCH, count - first);
    const created = await allSettled(
      Array.from({ length: batch }, (_, offset) =>
        tree.createChild(rootId, `Folder ${first + offset + 1}`),
      ),
    );
    for (const folder of created) {
      if (!folder) throw new Error("Folder creation failed.");
      folders.push(folder.id);
    }
    await waitIdle(sdk);
  }
}

/** Creates one note as the app does, and syncs it. */
export async function createNote(
  sdk: Tearleads,
  containerId: string,
  position: number,
): Promise<void> {
  const note = sdk.containerContents.documentLinks().openDocument({
    containerId,
    localId: crypto.randomUUID(),
    initialText: `Note ${position + 1}`,
  });
  if (
    !(await note.ensureInitialized()) ||
    !(await note.requestRemoteSyncAndWait())
  )
    throw new Error(`Note ${position + 1} did not sync.`);
}

async function createNotesRange(input: {
  readonly sdk: Tearleads;
  readonly folders: readonly string[];
  readonly start: number;
  readonly target: number;
  readonly perFolder: number;
  readonly waitIdle: WaitIdle;
}): Promise<number> {
  let created = input.start;
  while (created < input.target) {
    const first = created;
    const batch = Math.min(CREATE_BATCH, input.target - first);
    await allSettled(
      Array.from({ length: batch }, async (_, offset) => {
        const position = first + offset;
        const folder = input.folders[Math.floor(position / input.perFolder)];
        if (!folder) throw new Error("The note's folder is missing.");
        await createNote(input.sdk, folder, position);
      }),
    );
    created += batch;
    await input.waitIdle(input.sdk);
  }
  return created;
}

/**
 * Adds folders under `rootId` until they hold `count` notes at `perFolder` to
 * a folder, then the notes, and returns how many the account holds.
 */
export async function growNotes(
  sdk: Tearleads,
  rootId: string,
  folders: string[],
  input: {
    readonly count: number;
    readonly documents: number;
    readonly perFolder: number;
    readonly waitIdle: WaitIdle;
  },
): Promise<number> {
  const { count, perFolder, waitIdle } = input;
  await createFolders(
    sdk,
    rootId,
    folders,
    Math.ceil(count / perFolder),
    waitIdle,
  );
  return createNotesRange({
    sdk,
    folders,
    start: input.documents,
    target: count,
    perFolder,
    waitIdle,
  });
}
