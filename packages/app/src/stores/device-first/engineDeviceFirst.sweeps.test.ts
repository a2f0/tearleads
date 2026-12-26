import { afterEach, expect, type Mock, spyOn, test } from "bun:test";
import type {
  EngineClient,
  EngineClientCommand,
  EngineClientCommandResult,
  ReconciliationService,
} from "@tearleads/client-sdk";
import {
  createTestTearleads,
  openEngineClientForTest,
} from "../../../test/helpers/engineIntegrationHarness";
import { getOrCreateEngineDeviceFirst } from "./engineDeviceFirst";

const ROOT = "root-folder";
const PLANS = "plans-folder";

let closeEngine: (() => Promise<void>) | null = null;

afterEach(async () => {
  await closeEngine?.();
  closeEngine = null;
});

type HeldDocument = Extract<
  EngineClientCommandResult,
  { readonly kind: "allDocuments" }
>["result"]["documents"][number];

function heldNote(index: number) {
  return {
    containerId: PLANS,
    documentId: `document-${index}`,
    documentKind: "note",
    localId: `note-${index}`,
    title: "Plans",
    updatedAt: "2026-04-01T00:00:00.000Z",
  } satisfies HeldDocument;
}

const shardOf = (document: HeldDocument) => document.localId.slice(-2);

interface Sweeps {
  /** The commands that make the engine send requests, in order. */
  readonly commands: () => readonly EngineClientCommand[];
  readonly reconciler: ReconciliationService;
}

/**
 * The app's sweeps over a real engine that holds three folders and has no
 * server: the test answers each sync command in its place. The listing that a
 * refresh asks for is confirmed or not, as `listingConfirmed` says, and the
 * device holds `documents`.
 */
async function openSweeps(
  listingConfirmed: boolean,
  documents: readonly HeldDocument[] = [],
  onCommand: (command: EngineClientCommand) => void = () => undefined,
  deferredClearError?: string,
): Promise<Sweeps> {
  const client: EngineClient = await openEngineClientForTest({
    allowLocalSeeding: true,
  });
  closeEngine = () => client.close();
  const folder = {
    displayName: "Folder",
    effectiveAccessLevel: "admin",
    organizationId: "org-1",
  } as const;
  for (const container of [
    { ...folder, id: ROOT, metadataDocumentId: "root-document" },
    { ...folder, id: PLANS, metadataDocumentId: "plans-document" },
    // Created here and not on the server yet.
    { ...folder, id: "local-folder" },
  ]) {
    await client.dispatch({ method: "upsertContainer", params: container });
  }

  let generation = 1;
  let refreshStarted = false;
  const status = (
    rootRefreshInProgress = false,
  ): EngineClientCommandResult => ({
    kind: "syncStatus",
    status: {
      authenticated: true,
      credentialsInstalled: true,
      effects: [],
      ...(deferredClearError && refreshStarted && !rootRefreshInProgress
        ? { lastLaneErrors: { policy_cache_clear: deferredClearError } }
        : {}),
      lastWorkflowResult: null,
      lifecycle: "active",
      pendingAttachmentSyncs: [],
      pendingDocumentSyncs: [],
      pendingHttpRequestId: null,
      primaryAttention: null,
      realtimeState: "acknowledged",
      rootListingConfirmed: listingConfirmed,
      rootListingConfirmedGeneration: generation,
      rootRefreshInProgress,
      treeReady: true,
    },
  });
  const commands: EngineClientCommand[] = [];
  const local = client.dispatch.bind(client);
  const dispatch: Mock<EngineClient["dispatch"]> = spyOn(client, "dispatch");
  dispatch.mockImplementation(async (command) => {
    onCommand(command);
    if (command.method === "listAllDocuments") {
      const { limit = 200, offset = 0, shards } = command.options ?? {};
      const matching = documents.filter(
        (document) => !shards || shards.includes(shardOf(document)),
      );
      return {
        kind: "allDocuments",
        result: {
          documents: matching.slice(offset, offset + limit),
          shards: [],
          totalCount: matching.length,
        },
      };
    }
    if (command.method === "digestDocuments") {
      return {
        kind: "documentDigests",
        shards: Array.from(
          Map.groupBy(documents, shardOf),
          ([shard, held]) => ({
            content: "",
            documentCount: held.length,
            shard,
          }),
        ),
      };
    }
    if (!command.method.startsWith("sync")) return local(command);
    if (command.method === "syncStatus") return status();
    commands.push(command);
    if (command.method !== "syncRefreshRootLane") return status();
    refreshStarted = true;
    const begun = status(true);
    if (listingConfirmed) generation += 1;
    return begun;
  });

  const sdk = await createTestTearleads({ authenticated: true });
  const { reconciler } = getOrCreateEngineDeviceFirst(
    client,
    sdk.containerContents.workflowRuntime(),
  );
  return { commands: () => commands, reconciler };
}

const listsFolders = (
  confirmRootChildListing: boolean,
  clearPrincipalPolicyCaches?: boolean,
): EngineClientCommand => ({
  method: "syncRefreshRootLane",
  options: {
    ...(clearPrincipalPolicyCaches !== undefined
      ? { clearPrincipalPolicyCaches }
      : {}),
    confirmRootChildListing,
  },
});
const listsDocuments: readonly EngineClientCommand[] = [
  { containerId: PLANS, method: "syncNow" },
  { containerId: ROOT, method: "syncNow" },
];

const byFolder = (commands: readonly EngineClientCommand[]) =>
  Array.from(commands).sort((left, right) =>
    JSON.stringify(left) < JSON.stringify(right) ? -1 : 1,
  );

// Each command costs requests that no budget of the simulator sees, because
// the app sends it: one more sweep, or one for a folder that the server does
// not list, is a request for every account each time.
test("Refresh lists the folders once, and the documents of each folder the server has", async () => {
  const { commands, reconciler } = await openSweeps(true);
  await reconciler.catchUpNow();
  const [first, ...rest] = commands();
  expect(first).toEqual(listsFolders(true));
  expect(byFolder(rest)).toEqual([...listsDocuments]);
});

test("Rebuild Sync State does what Refresh does, then syncs every document the device lists", async () => {
  // More than the engine lists at once.
  const held = Array.from({ length: 2_001 }, (_, index) => heldNote(index));
  const { commands, reconciler } = await openSweeps(true, [
    ...held,
    // Written here and not on the server yet: it has nothing to check against.
    { ...heldNote(3_000), documentId: null },
  ]);
  await reconciler.reconcileNow();
  const [first, ...rest] = commands();
  expect(first).toEqual(listsFolders(true, true));
  expect(byFolder(rest.slice(0, 2))).toEqual([...listsDocuments]);
  expect(byFolder(rest.slice(2))).toEqual(
    byFolder(
      held.map(({ documentId, localId }) => ({
        documentId,
        localId,
        method: "syncRequestDocumentSync",
      })),
    ),
  );
});

test("a document deleted while a Rebuild lists documents hides no other", async () => {
  const held = Array.from({ length: 2_001 }, (_, index) => heldNote(index));
  let pages = 0;
  const { commands, reconciler } = await openSweeps(true, held, (command) => {
    if (command.method !== "listAllDocuments") return;
    pages += 1;
    if (pages === 2) held.shift();
  });
  await reconciler.reconcileNow();
  const synced = commands().flatMap((command) =>
    command.method === "syncRequestDocumentSync" ? [command.localId] : [],
  );
  expect(synced).toHaveLength(2_000);
  expect(synced).toContain("note-2000");
});

test("a Rebuild cancelled while it lists documents lists no more", async () => {
  const cancel = new AbortController();
  const held = Array.from({ length: 2_001 }, (_, index) => heldNote(index));
  let pages = 0;
  const { commands, reconciler } = await openSweeps(true, held, (command) => {
    if (command.method !== "listAllDocuments") return;
    pages += 1;
    cancel.abort();
  });
  await reconciler.reconcileNow({ signal: cancel.signal });
  expect(pages).toBe(1);
  expect(byFolder(commands().slice(1))).toEqual([...listsDocuments]);
});

test("a cancelled Rebuild syncs no more documents", async () => {
  const cancel = new AbortController();
  const held = [heldNote(0), heldNote(1), heldNote(2)];
  const { commands, reconciler } = await openSweeps(true, held, (command) => {
    if (command.method === "syncRequestDocumentSync") cancel.abort();
  });
  await reconciler.reconcileNow({ signal: cancel.signal });
  const synced = commands().filter(
    ({ method }) => method === "syncRequestDocumentSync",
  );
  expect(synced).toHaveLength(1);
});

test("opening Explorer lists the folders, and no documents", async () => {
  const { commands, reconciler } = await openSweeps(true);
  await reconciler.reconcileRootContainersNow();
  expect(commands()).toEqual([listsFolders(false)]);
});

test("Refresh asks for everything once when the folders could not be listed", async () => {
  const { commands, reconciler } = await openSweeps(false);
  await reconciler.catchUpNow();
  const [first, second, ...rest] = commands();
  expect([first, second]).toEqual([listsFolders(true), { method: "syncNow" }]);
  expect(byFolder(rest)).toEqual([...listsDocuments]);
});

test("a cancelled Refresh asks for nothing more", async () => {
  const { commands, reconciler } = await openSweeps(true);
  await reconciler.catchUpNow({ signal: AbortSignal.abort() });
  expect(commands()).toEqual([]);
});

test("Rebuild surfaces a failed policy-cache clear instead of falling back to Sync now", async () => {
  const { commands, reconciler } = await openSweeps(
    true,
    [heldNote(0)],
    (command) => {
      if (command.method === "syncRefreshRootLane") {
        throw new Error("[repo_error] SQLITE_CORRUPT");
      }
    },
  );
  await expect(reconciler.reconcileNow()).rejects.toThrow("SQLITE_CORRUPT");
  expect(commands()).toEqual([]);
});

test("Rebuild surfaces a failed deferred policy-cache clear instead of falling back to Sync now", async () => {
  const { commands, reconciler } = await openSweeps(
    false,
    [heldNote(0)],
    undefined,
    "SQLITE_CORRUPT",
  );
  await expect(reconciler.reconcileNow()).rejects.toThrow("SQLITE_CORRUPT");
  expect(commands()).toEqual([listsFolders(true, true)]);
});

test("signed-out or offline Rebuild does not fail and falls back cleanly", async () => {
  for (const code of [
    "sync_logged_out",
    "sync_not_authenticated",
    "sync_offline",
  ]) {
    const { commands, reconciler } = await openSweeps(
      true,
      [heldNote(0)],
      (command) => {
        if (command.method === "syncRefreshRootLane") {
          throw new Error(`[${code}] unavailable`);
        }
      },
    );
    await reconciler.reconcileNow();
    expect(commands()[0]).toEqual({ method: "syncNow" });
  }
});
