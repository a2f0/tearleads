import {
  type ContainerContentsStore,
  getOrCreateDomainSyncCoordinator,
  LEGAL_TERMS_VERSION,
  type Tearleads,
} from "@tearleads/client-sdk";
import { openLocalDatabase } from "../localDatabase";
import { createSdkHost } from "../sdkHost";

/** Folders created between waits for the SDK's queued writes to settle. */
const CREATE_BATCH = 50;
const NOTE_CREATE_BATCH = 25;
const SETTLE_TIMEOUT_MS = 120_000;

/**
 * The parent of the `index`th created folder in a breadth-first tree of
 * `fanout` children per folder, rooted at position 0 of `order` (the root).
 */
export function parentPosition(index: number, fanout: number): number {
  return Math.floor(index / fanout);
}

async function waitUntil(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  while (!check()) {
    if (Date.now() >= deadline)
      throw new Error(`Timed out waiting for ${what}.`);
    await Bun.sleep(10);
  }
}

async function growFolderTree(input: {
  readonly created: string[];
  readonly fanout: number;
  readonly heldIds: () => string[];
  readonly progress: (held: number) => void;
  readonly rootId: string;
  readonly settle: () => Promise<void>;
  readonly size: number;
  readonly store: ContainerContentsStore;
}): Promise<void> {
  const order = [input.rootId, ...input.created];
  while (input.heldIds().length < input.size) {
    const first = input.created.length;
    // A batch creates only folders whose parents already exist.
    const batch = Math.min(
      CREATE_BATCH,
      input.size - input.heldIds().length,
      order.length * input.fanout - first,
    );
    const folders = await Promise.all(
      Array.from({ length: batch }, (_, offset) => {
        const parentId = order[parentPosition(first + offset, input.fanout)];
        if (!parentId) throw new Error("Folder tree parent is missing.");
        return input.store.createChild(
          parentId,
          `Folder ${first + offset + 1}`,
        );
      }),
    );
    for (const folder of folders) {
      if (!folder) throw new Error("Folder creation failed.");
      input.created.push(folder.id);
      order.push(folder.id);
    }
    await input.settle();
    input.progress(input.heldIds().length);
  }
  if (input.heldIds().length !== input.size)
    throw new Error(
      `The tree holds ${input.heldIds().length}, not ${input.size}.`,
    );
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
  readonly sdk: Tearleads;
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
        const note = input.sdk.containerContents.documentLinks().openDocument({
          containerId: folderId,
          localId: crypto.randomUUID(),
          initialText: `Note ${ordinal} in ${folderId.slice(0, 8)}`,
        });
        if (
          !(await note.ensureInitialized()) ||
          !(await note.requestRemoteSyncAndWait())
        ) {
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

async function registerFolderTreeSdk(
  origin: string,
  options: Parameters<typeof createSdkHost>[3],
) {
  const database = await openLocalDatabase();
  const sdk: Tearleads = createSdkHost(
    origin,
    crypto.randomUUID(),
    database.client,
    options,
  );
  try {
    await sdk.identity.generate();
    // The operator running the probe agrees to the terms for its accounts.
    const account = await sdk.session.registerIdentity({
      acceptedLegalTermsVersion: LEGAL_TERMS_VERSION,
    });
    if (!account || "status" in account)
      throw new Error("Registration failed.");
    if (!(await sdk.session.login(account.challenge)))
      throw new Error("Login failed.");
    const store = sdk.containerContents.openTree();
    store.updateRuntime(sdk.containerContents.workflowRuntime());
    await waitUntil(() => store.getSnapshot().ready, "the folder tree");
    return { database, sdk, store };
  } catch (error) {
    sdk.dispose();
    database.close();
    throw error;
  }
}

/**
 * One registered account whose folder tree grows through the public SDK, as
 * the app grows it: each folder is committed locally, then synced to the API
 * with its signed manifests.
 */
export async function openFolderAccount(
  origin: string,
  options: Parameters<typeof createSdkHost>[3] = {},
) {
  const { database, sdk, store } = await registerFolderTreeSdk(origin, options);
  const created: string[] = [];
  const seededByFolder = new Map<string, number>();
  const rootId = sdk.session.containerId;
  const userId = sdk.session.userId;
  if (!rootId || !userId) throw new Error("The session has no root folder.");

  async function settle(): Promise<void> {
    const coordinator = getOrCreateDomainSyncCoordinator(
      sdk.runtime.input().state.domainScope,
    );
    if (!(await coordinator.waitForIdle({ timeoutMs: SETTLE_TIMEOUT_MS })))
      throw new Error("Queued folder writes did not settle.");
  }

  /** Every container the local tree holds, as the app declares on connect. */
  function heldIds(): string[] {
    return store.getSnapshot().nodes.map((node) => node.id);
  }
  // The root and the system containers registration provisioned.
  const initial = [rootId, ...heldIds().filter((id) => id !== rootId)];

  return {
    userId,
    /** The identity's keys, for signing a second device in to this account. */
    keyPackage: () => sdk.identity.exportKeyPackage(),
    /** Root-lane entries declared under subtree-root routing. */
    rootContainerIds(): string[] {
      const nodes = store.getSnapshot().nodes;
      const nodeIds = new Set(nodes.map((node) => node.id));
      const roots = nodes
        .filter(
          (node) =>
            node.parentId === null ||
            node.rootLaneMember === true ||
            !nodeIds.has(node.parentId),
        )
        .map((node) => node.id);
      return roots.length > 0 ? roots : [rootId];
    },
    /** The initial folders, then created folders in breadth-first order. */
    declarationOrder(): string[] {
      const order = [...initial, ...created];
      const held = new Set(heldIds());
      if (held.size !== order.length || order.some((id) => !held.has(id)))
        throw new Error("The local tree does not hold the created folders.");
      return order;
    },
    /** Total user notes seeded into created folders so far. */
    documents(): number {
      return countSeededDocuments(seededByFolder);
    },
    /** Creates folders (and optional per-folder notes) until the tree holds `size` containers in all. */
    async grow(
      size: number,
      fanout: number,
      progress: (held: number) => void = () => undefined,
      documentsPerFolder = 0,
    ): Promise<void> {
      await growFolderTree({
        created,
        fanout,
        heldIds,
        progress,
        rootId,
        settle,
        size,
        store,
      });
      await seedFolderDocuments({
        created,
        documentsPerFolder,
        sdk,
        seededByFolder,
        settle,
      });
    },
    close(): void {
      sdk.dispose();
      database.close();
    },
  };
}
