import {
  generatePerfIdentity,
  openPerfEngineHost,
  type PerfEngineHost,
} from "../engineHost";

/** Folders created between waits for queued writes to settle. */
const CREATE_BATCH = 50;
const NOTE_CREATE_BATCH = 25;

/**
 * The parent of the `index`th created folder in a breadth-first tree of
 * `fanout` children per folder, rooted at position 0 of `order` (the root).
 */
export function parentPosition(index: number, fanout: number): number {
  return Math.floor(index / fanout);
}

export interface FolderTreeNoteWriter {
  createNote(input: {
    readonly containerId: string;
    readonly text: string;
  }): Promise<boolean>;
}

async function listContainerIds(host: PerfEngineHost): Promise<string[]> {
  const listed = await host.client.dispatch({ method: "listContainers" });
  if (listed.kind !== "containers") {
    throw new Error("Could not list local containers.");
  }
  return listed.containers.map((container) => container.id);
}

async function growFolderTree(input: {
  readonly created: string[];
  readonly fanout: number;
  readonly host: PerfEngineHost;
  readonly organizationId: string;
  readonly progress: (held: number) => void;
  readonly rootId: string;
  readonly size: number;
  readonly userId: string;
}): Promise<void> {
  const order = [input.rootId, ...input.created];
  let held = await listContainerIds(input.host);
  while (held.length < input.size) {
    const first = input.created.length;
    const batch = Math.min(
      CREATE_BATCH,
      input.size - held.length,
      order.length * input.fanout - first,
    );
    for (let offset = 0; offset < batch; offset += 1) {
      const parentId = order[parentPosition(first + offset, input.fanout)];
      if (!parentId) throw new Error("Folder tree parent is missing.");
      const res = await input.host.client.dispatch({
        method: "createChildContainer",
        params: {
          name: `Folder ${first + offset + 1}`,
          organizationId: input.organizationId,
          parentId,
          userId: input.userId,
        },
      });
      if (res.kind !== "childContainerCreated") {
        throw new Error("Folder creation failed.");
      }
      input.created.push(res.result.container.id);
      order.push(res.result.container.id);
    }
    await input.host.waitForSyncIdle();
    held = await listContainerIds(input.host);
    input.progress(held.length);
  }
  if (held.length !== input.size) {
    throw new Error(`The tree holds ${held.length}, not ${input.size}.`);
  }
}

export function countSeededDocuments(
  seededByFolder: ReadonlyMap<string, number>,
): number {
  let total = 0;
  for (const count of seededByFolder.values()) total += count;
  return total;
}

export async function seedFolderDocuments(input: {
  readonly created: readonly string[];
  readonly documentsPerFolder: number;
  readonly noteWriter: FolderTreeNoteWriter;
  readonly seededByFolder: Map<string, number>;
  readonly settle: () => Promise<void>;
}): Promise<void> {
  if (input.documentsPerFolder <= 0) return;
  const targets: { readonly folderId: string; readonly ordinal: number }[] = [];
  for (const folderId of input.created) {
    const existing = input.seededByFolder.get(folderId) ?? 0;
    for (
      let ordinal = existing + 1;
      ordinal <= input.documentsPerFolder;
      ordinal += 1
    ) {
      targets.push({ folderId, ordinal });
    }
  }
  for (let start = 0; start < targets.length; start += NOTE_CREATE_BATCH) {
    const slice = targets.slice(start, start + NOTE_CREATE_BATCH);
    const results = await Promise.allSettled(
      slice.map(async ({ folderId, ordinal }) => {
        const ok = await input.noteWriter.createNote({
          containerId: folderId,
          text: `Note ${ordinal} in ${folderId.slice(0, 8)}`,
        });
        if (!ok) {
          throw new Error(`Note ${ordinal} in ${folderId} did not sync.`);
        }
        return { folderId, ordinal };
      }),
    );
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      const { folderId, ordinal } = result.value;
      input.seededByFolder.set(
        folderId,
        Math.max(input.seededByFolder.get(folderId) ?? 0, ordinal),
      );
    }
    await input.settle();
  }
}

function createEngineNoteWriter(
  host: PerfEngineHost,
  context: { readonly organizationId: string; readonly userId: string },
): FolderTreeNoteWriter {
  return {
    async createNote({ containerId, text }) {
      const localId = crypto.randomUUID();
      const opened = await host.client.dispatch({
        method: "openDocumentSession",
        params: {
          containerId,
          createIfMissing: true,
          documentKind: "note",
          initialText: text,
          localId,
          organizationId: context.organizationId,
          userId: context.userId,
        },
      });
      if (opened.kind !== "documentSessionSnapshot") return false;
      await host.client.dispatch({
        localId,
        method: "closeDocumentSession",
      });
      return true;
    },
  };
}

/**
 * One registered account whose folder tree grows through the Rust `EngineClient`,
 * committing each folder locally and syncing signed manifests to the API.
 */
export async function openFolderAccount(origin: string) {
  const host = await openPerfEngineHost({ origin });
  try {
    const identity = await generatePerfIdentity();
    const registered = await host.register(identity);
    const loggedIn = await host.login({
      challengeHex: registered.challenge,
      identity,
      userId: registered.userId,
    });
    const organizationId = loggedIn.organizationId ?? registered.organizationId;
    const rootId = loggedIn.rootContainerId ?? registered.rootContainerId;
    if (!rootId || !organizationId) {
      throw new Error("The session has no root folder or organization.");
    }
    await host.startLiveSync({
      identity,
      organizationId,
      token: loggedIn.token,
      userId: loggedIn.userId,
    });
    await host.waitForSyncIdle();

    const created: string[] = [];
    const seededByFolder = new Map<string, number>();
    const initialIds = await listContainerIds(host);
    const initial = [rootId, ...initialIds.filter((id) => id !== rootId)];
    const noteWriter = createEngineNoteWriter(host, {
      organizationId,
      userId: loggedIn.userId,
    });

    return {
      userId: loggedIn.userId,
      async rootContainerIds(): Promise<string[]> {
        const listed = await host.client.dispatch({ method: "listContainers" });
        if (listed.kind !== "containers") return [rootId];
        const nodeIds = new Set(listed.containers.map((c) => c.id));
        const roots = listed.containers
          .filter(
            (c) =>
              c.parentId === null ||
              c.rootLaneMember === true ||
              !nodeIds.has(c.parentId),
          )
          .map((c) => c.id);
        return roots.length > 0 ? roots : [rootId];
      },
      async declarationOrder(): Promise<string[]> {
        const order = [...initial, ...created];
        const held = new Set(await listContainerIds(host));
        if (held.size !== order.length || order.some((id) => !held.has(id))) {
          throw new Error("The local tree does not hold the created folders.");
        }
        return order;
      },
      documents(): number {
        return countSeededDocuments(seededByFolder);
      },
      async grow(
        size: number,
        fanout: number,
        progress: (held: number) => void = () => undefined,
        documentsPerFolder = 0,
      ): Promise<void> {
        await growFolderTree({
          created,
          fanout,
          host,
          organizationId,
          progress,
          rootId,
          size,
          userId: loggedIn.userId,
        });
        await seedFolderDocuments({
          created,
          documentsPerFolder,
          noteWriter,
          seededByFolder,
          settle: () => host.waitForSyncIdle(),
        });
      },
      async close(): Promise<void> {
        await host.close();
      },
    };
  } catch (error) {
    await host.close();
    throw error;
  }
}
