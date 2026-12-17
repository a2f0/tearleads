import { afterEach, expect, test } from "bun:test";
import {
  expectNoSecurityIncidents,
  pendingWriteSummariesFor,
} from "../harness/expectations";
import type { ObservedRequest } from "../harness/transport";
import { until } from "../harness/until";
import { type Folder, type User, World } from "../harness/world";

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

function isPost(path: string) {
  return (request: ObservedRequest): boolean =>
    request.method === "POST" && request.path === path;
}

interface LostFolderCreate {
  readonly device: NonNullable<User["devices"][number]>;
  readonly folderId: string;
  readonly reconnect: () => void;
}

function requireFolder(
  folders: ReadonlyMap<string, Folder>,
  name: string,
): Folder {
  const folder = folders.get(name);
  if (!folder) throw new Error(`missing folder ${name}`);
  return folder;
}

interface ScenarioOptions {
  readonly folderNames: readonly string[];
  readonly lostName: string;
  readonly offlineMutate?: (
    tree: Awaited<ReturnType<NonNullable<User["devices"][number]>["tree"]>>,
    folderId: string,
    folders: ReadonlyMap<string, Folder>,
  ) => Promise<void>;
  readonly peerAction: { readonly moveTo?: string; readonly purge?: boolean };
}

async function setupLostCreateWithPeer(opts: ScenarioOptions) {
  world = await World.create();
  const alice = await world.register("alice");
  const root = world.root(alice);
  const folders = new Map<string, Folder>();
  for (const name of opts.folderNames) {
    folders.set(name, await world.createFolder(alice, root, name));
  }
  const drafts = requireFolder(folders, "Drafts");
  const [device] = alice.devices;
  if (!device) throw new Error("alice has no device");
  const tree = await device.tree();
  const lostHold = device.transport.hold(
    "after-response",
    isPost("/containers/with-metadata-document"),
  );
  let down = false;
  device.transport.overrideResponses(
    () => down,
    () => new Response("Network is down", { status: 503 }),
  );
  const created = await tree.createChild(drafts.id, opts.lostName);
  if (!created) throw device.failure("could not queue child folder");
  expect((await lostHold.wait()).status).toBe(200);
  down = true;
  device.setOnline(false);
  lostHold.drop();
  await device.idle();
  if (opts.offlineMutate) {
    await opts.offlineMutate(tree, created.id, folders);
  }

  const peer = await world.newDevice(alice);
  for (const folder of folders.values()) {
    await peer.holdFolder(folder.id);
  }
  const peerTree = await peer.tree();
  await until(
    () => peerTree.getSnapshot().nodes.some((node) => node.id === created.id),
    `peer to discover ${opts.lostName}`,
  );
  if (opts.peerAction.moveTo) {
    const dest = requireFolder(folders, opts.peerAction.moveTo);
    expect(await peerTree.moveContainer(created.id, dest.id)).not.toBeNull();
    await peer.idle();
  }
  if (opts.peerAction.purge) {
    expect(await peerTree.purgeContainer(created.id)).toBe(true);
    await peer.idle();
  }

  const lost: LostFolderCreate = {
    device,
    folderId: created.id,
    reconnect: () => {
      down = false;
    },
  };
  return { activeWorld: world, alice, folders, lost, peer, peerTree, root };
}

async function assertContainerSettled(
  restarted: NonNullable<User["devices"][number]>,
  folderId: string,
  expectedParentId: string | null,
) {
  const tree = await restarted.tree();
  expect(
    await pendingWriteSummariesFor(restarted, folderId, "container"),
  ).toEqual([]);
  expect(restarted.failedLanes()).toEqual([]);
  const node = tree.getSnapshot().nodes.find((entry) => entry.id === folderId);
  if (expectedParentId === null) {
    expect(node).toBeUndefined();
  } else {
    expect(node?.parentId).toBe(expectedParentId);
  }
  return tree;
}

async function runDiscoveryFirstRestart(
  activeWorld: World,
  actor: User,
  lost: LostFolderCreate,
  holdAfterSync?: string,
) {
  lost.reconnect();
  const restarted = await activeWorld.restartDevice(actor, lost.device);
  const restartedTree = await restarted.tree();
  restartedTree.requestSync();
  await restarted.idle();
  if (holdAfterSync) {
    await restarted.holdFolder(holdAfterSync);
    await restarted.idle();
  }
  return { restarted, restartedTree };
}

async function runRetryBeforeDiscovery(
  activeWorld: World,
  actor: User,
  lost: LostFolderCreate,
  whileDiscoveryHeld: (
    restarted: NonNullable<User["devices"][number]>,
  ) => Promise<void>,
) {
  lost.reconnect();
  const restarted = await activeWorld.restartDevice(actor, lost.device, false);
  const heldDiscovery = restarted.transport.hold(
    "before-request",
    isPost("/containers/parent-lanes/query"),
  );
  const retryConflict = restarted.transport.hold(
    "after-response",
    isPost("/containers/with-metadata-document"),
  );
  restarted.setOnline(true);
  expect((await retryConflict.wait()).status).toBe(409);
  retryConflict.release();
  await whileDiscoveryHeld(restarted);
  heldDiscovery.release();
  await restarted.idle();
  return restarted;
}

async function assertDiscoveryFirstScenario(
  opts: ScenarioOptions & {
    readonly expectedParentKey: string | null;
    readonly holdAfterSyncKey?: string;
  },
) {
  const ctx = await setupLostCreateWithPeer(opts);
  const { restarted } = await runDiscoveryFirstRestart(
    ctx.activeWorld,
    ctx.alice,
    ctx.lost,
    opts.holdAfterSyncKey
      ? requireFolder(ctx.folders, opts.holdAfterSyncKey).id
      : undefined,
  );
  await assertContainerSettled(
    restarted,
    ctx.lost.folderId,
    opts.expectedParentKey
      ? requireFolder(ctx.folders, opts.expectedParentKey).id
      : null,
  );
  return ctx;
}

function moveOfflineTo(
  destName: string,
): NonNullable<ScenarioOptions["offlineMutate"]> {
  return async (tree, folderId, folders) => {
    const destId = requireFolder(folders, destName).id;
    expect(await tree.moveContainer(folderId, destId)).not.toBeNull();
  };
}

async function assertRetryBeforeDiscoveryPurged(
  opts: ScenarioOptions,
  waitLabel: string,
) {
  const ctx = await setupLostCreateWithPeer(opts);
  const restarted = await runRetryBeforeDiscovery(
    ctx.activeWorld,
    ctx.alice,
    ctx.lost,
    async (device) => {
      await until(
        async () =>
          (
            await pendingWriteSummariesFor(
              device,
              ctx.lost.folderId,
              "container",
            )
          ).some((entry) => entry.primaryRefusalCode === "destination_deleted"),
        waitLabel,
      );
    },
  );
  await assertContainerSettled(restarted, ctx.lost.folderId, null);
  expectNoSecurityIncidents(ctx.activeWorld);
}

// Quadrant 1: Peer moves the folder (Drafts -> Archive) after the committed
// create response was lost; parent-lane discovery runs alongside/before retry.
test("a folder create retried after a peer moved the folder settles in the peer's destination (discovery-first)", async () => {
  const ctx = await assertDiscoveryFirstScenario({
    expectedParentKey: "Archive",
    folderNames: ["Drafts", "Archive"],
    lostName: "Sub",
    peerAction: { moveTo: "Archive" },
  });
  expectNoSecurityIncidents(ctx.activeWorld);
}, 240_000);

// Quadrant 2: Peer moves the folder (Drafts -> Archive) after the committed
// create response was lost; create retry runs BEFORE parent-lane discovery.
test("a folder create retried before discovery after a peer moved the folder adopts through epoch-1 lineage", async () => {
  const ctx = await setupLostCreateWithPeer({
    folderNames: ["Drafts", "Archive"],
    lostName: "SubRetryFirst",
    peerAction: { moveTo: "Archive" },
  });
  const archiveId = requireFolder(ctx.folders, "Archive").id;
  const restarted = await runRetryBeforeDiscovery(
    ctx.activeWorld,
    ctx.alice,
    ctx.lost,
    async (device) => {
      const tree = await device.tree();
      await until(
        () =>
          tree.getSnapshot().nodes.find((n) => n.id === ctx.lost.folderId)
            ?.parentId === archiveId,
        "retry-first adoption to settle SubRetryFirst in Archive",
      );
    },
  );
  await assertContainerSettled(restarted, ctx.lost.folderId, archiveId);
  expectNoSecurityIncidents(ctx.activeWorld);
}, 240_000);

// Quadrant 3: Peer permanently deletes (purges) the folder after the committed
// create response was lost; parent-lane discovery runs before create retry.
test("a folder create retried after a peer permanently deleted the folder settles cleanly (discovery-first)", async () => {
  const ctx = await assertDiscoveryFirstScenario({
    expectedParentKey: null,
    folderNames: ["Drafts"],
    holdAfterSyncKey: "Drafts",
    lostName: "Ephemeral",
    peerAction: { purge: true },
  });
  expectNoSecurityIncidents(ctx.activeWorld);
}, 240_000);

// Quadrant 4: Peer permanently deletes (purges) the folder after the committed
// create response was lost; create retry runs BEFORE parent-lane discovery.
test("a folder create retried before discovery after a peer permanently deleted the folder crawls parent and settles", async () => {
  await assertRetryBeforeDiscoveryPurged(
    {
      folderNames: ["Drafts"],
      lostName: "EphemeralRetryFirst",
      peerAction: { purge: true },
    },
    "retry-first 404 to park EphemeralRetryFirst as destination_deleted",
  );
}, 240_000);

// Quadrant 5: Peer moves the folder to Archive and then permanently deletes it
// from Archive; the tombstone arrives on parent:Archive (not parent:Drafts).
test("a folder create retried after a peer moved and then permanently deleted the folder settles cleanly", async () => {
  const ctx = await assertDiscoveryFirstScenario({
    expectedParentKey: null,
    folderNames: ["Drafts", "Archive"],
    lostName: "MovedThenPurged",
    peerAction: { moveTo: "Archive", purge: true },
  });
  expectNoSecurityIncidents(ctx.activeWorld);
}, 240_000);

// Quadrant 6: Offline local pre-hydration move (Drafts -> Work) combined with
// a peer move (Drafts -> Archive) converges both devices in Work.
test("a local pre-hydration move combined with a peer move settles in the user's destination", async () => {
  const ctx = await assertDiscoveryFirstScenario({
    expectedParentKey: "Work",
    folderNames: ["Drafts", "Archive", "Work"],
    lostName: "BothMoved",
    offlineMutate: moveOfflineTo("Work"),
    peerAction: { moveTo: "Archive" },
  });
  const workId = requireFolder(ctx.folders, "Work").id;
  ctx.peerTree.requestSync();
  await ctx.peer.idle();
  await until(
    () =>
      ctx.peerTree.getSnapshot().nodes.find((n) => n.id === ctx.lost.folderId)
        ?.parentId === workId,
    "peer to observe Alice's owed move into Work",
  );
  expectNoSecurityIncidents(ctx.activeWorld);
}, 240_000);

// Quadrant 7: Offline rename (>1 metadata updates) + peer permanent delete
// retains the folder metadata in Recovery Folders instead of discarding edits.
test("a peer delete after an extra offline metadata edit retains the folder for recovery", async () => {
  const ctx = await setupLostCreateWithPeer({
    folderNames: ["Drafts"],
    lostName: "RenamedBeforeDelete",
    offlineMutate: async (tree, folderId) => {
      expect(
        await tree.renameContainer(folderId, "Offline Rename"),
      ).not.toBeNull();
    },
    peerAction: { purge: true },
  });
  const { restarted, restartedTree } = await runDiscoveryFirstRestart(
    ctx.activeWorld,
    ctx.alice,
    ctx.lost,
    requireFolder(ctx.folders, "Drafts").id,
  );
  expect(restarted.failedLanes()).toEqual([]);
  expect(
    restartedTree
      .getSnapshot()
      .nodes.some((node) => node.id === ctx.lost.folderId),
  ).toBe(false);
  const orgId = restartedTree
    .getSnapshot()
    .nodes.find((node) => node.id === ctx.root.id)?.organizationId;
  if (!orgId) throw new Error("root organizationId missing");
  const recoveryFolders = await restarted.sdk.containerContents
    .documentQueries()
    .listRecoveryFolders({ currentOrganizationId: orgId });
  expect(
    recoveryFolders.find((entry) => entry.containerId === ctx.lost.folderId)
      ?.name,
  ).toBe("Offline Rename");
  expectNoSecurityIncidents(ctx.activeWorld);
}, 240_000);

// Quadrant 8: Alice moves the uncommitted folder locally (Drafts -> Work)
// while offline, and a peer permanently deletes it from Drafts; retry runs
// BEFORE discovery, hits 409 -> 404, crawls org parent lanes (including Drafts
// and Work), and settles cleanly when parent:Drafts returns the tombstone.
test("a locally moved folder create retried before discovery after peer permanent delete crawls its birth parent and settles", async () => {
  await assertRetryBeforeDiscoveryPurged(
    {
      folderNames: ["Drafts", "Work"],
      lostName: "MovedLocallyThenPurged",
      offlineMutate: moveOfflineTo("Work"),
      peerAction: { purge: true },
    },
    "retry-first 404 after local move to park as destination_deleted",
  );
}, 240_000);

// Quadrant 9: Peer moves the folder (Drafts -> Archive) and then permanently
// deletes it from Archive; Alice retries BEFORE discovery, hits 409 -> 404,
// crawls cached synced org parent lanes (including Archive), and settles once
// parent:Archive delivers the deletion tombstone.
test("a folder create retried before discovery after peer move then permanent delete crawls org parents and settles", async () => {
  await assertRetryBeforeDiscoveryPurged(
    {
      folderNames: ["Drafts", "Archive"],
      lostName: "MovedThenPurgedRetryFirst",
      peerAction: { moveTo: "Archive", purge: true },
    },
    "retry-first 404 after peer move-then-delete to park as destination_deleted",
  );
}, 240_000);

// Quadrant 10: Hydrated create whose adoption projection fetch first hits 403
// (2FA required) and then 409 (projection stale) stays pending with backoff
// and settles cleanly once the server returns the verified projection.
test("a hydrated folder create whose adoption gets 403 then 409 stays pending and settles on recovery", async () => {
  const ctx = await setupLostCreateWithPeer({
    folderNames: ["Drafts", "Archive"],
    lostName: "HydratedRecover403",
    peerAction: { moveTo: "Archive" },
  });
  ctx.lost.reconnect();
  const restarted = await ctx.activeWorld.restartDevice(
    ctx.alice,
    ctx.lost.device,
    false,
  );
  let failuresLeft = 2;
  restarted.transport.overrideResponses(
    (req) =>
      failuresLeft > 0 &&
      req.method === "POST" &&
      req.path === "/containers/writer-projections/query",
    () => {
      failuresLeft -= 1;
      return failuresLeft === 1
        ? new Response(
            JSON.stringify({
              code: "organization_two_factor_required",
              error: "2FA required",
            }),
            { status: 403, headers: { "content-type": "application/json" } },
          )
        : new Response(
            JSON.stringify({
              code: "container_projection_state_invalid",
              error: "projection stale",
            }),
            { status: 409, headers: { "content-type": "application/json" } },
          );
    },
  );
  restarted.setOnline(true);
  await until(() => failuresLeft === 0, "adoption to observe 403 and 409");
  await until(
    async () =>
      (
        await pendingWriteSummariesFor(
          restarted,
          ctx.lost.folderId,
          "container",
        )
      ).length === 0,
    "hydrated create to settle after 403 and 409 adoption backoff",
  );
  await restarted.idle();
  await assertContainerSettled(
    restarted,
    ctx.lost.folderId,
    requireFolder(ctx.folders, "Archive").id,
  );
  expectNoSecurityIncidents(ctx.activeWorld);
}, 240_000);
