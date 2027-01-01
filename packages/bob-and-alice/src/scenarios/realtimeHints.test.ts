import { expect, test } from "bun:test";
import type { Device } from "../harness/device";
import { expectNoSecurityIncidents } from "../harness/expectations";
import { until } from "../harness/until";
import {
  type Folder,
  primary,
  type SharedDocument,
  type User,
  type World,
} from "../harness/world";
import { connectRealtime, type WsFrame } from "./realtimeObserver.testUtils";
import {
  registerOrgMembers,
  useScenarioWorld,
} from "./scenarioSetup.testUtils";

const scenario = useScenarioWorld();

const LIVE_SYNC_FRAME_TYPES = new Set<unknown>([
  "document_update_created",
  "document_mutation_created",
  "container_mutation_created",
  "container_children_changed",
  "container_path_changed",
]);

type RealtimeSocket = Awaited<ReturnType<typeof connectRealtime>>;

async function localDocumentText(
  device: Device,
  documentId: string,
): Promise<string | null> {
  const localId =
    await device.sdk.documents.findLocalIdByDocumentId(documentId);
  if (!localId) return null;
  const store = device.sdk.documents.open(
    { documentId, localId },
    { createIfMissing: false, remoteSyncMode: "on-demand" },
  );
  if (!(await store.ensureInitialized())) return null;
  return store.getSnapshot().text;
}

async function createSubtreeFolders(world: World) {
  const [alice, bob] = await registerOrgMembers(world, "alice", ["bob"]);
  const privateFolder = await world.createFolder(
    alice,
    world.root(alice),
    "Private",
  );
  const shared = await world.createFolder(alice, world.root(alice), "Shared");
  const child = await world.createFolder(alice, shared, "Child");
  return { alice, bob, child, privateFolder, shared };
}

async function shareAndConnectLiveSocket(
  world: World,
  alice: User,
  bob: User,
  shared: Folder,
  child: Folder,
) {
  await world.shareWithUser(alice, shared, bob);
  const bobDevice = primary(bob);
  const handle = await bobDevice.openDeviceFirst();
  await bobDevice.holdFolder(shared.id);
  await bobDevice.holdFolder(child.id);

  let nextEventId = 0;
  const socket = await connectRealtime(bobDevice, (frame) => {
    if (LIVE_SYNC_FRAME_TYPES.has(frame.type)) {
      bobDevice.sdk.events.push({ ...frame, id: String(nextEventId++) });
    }
  });
  return { bobDevice, handle, socket };
}

async function hydrateInitialChildDocument(
  bobDevice: Device,
  handle: Awaited<ReturnType<Device["openDeviceFirst"]>>,
  childDoc: SharedDocument,
): Promise<void> {
  bobDevice.sdk.events.setConnected(true);
  handle.view.updateRuntime(bobDevice.sdk.containerContents.workflowRuntime());
  await until(
    async () =>
      (await localDocumentText(bobDevice, childDoc.documentId)) === "child v1",
    "Bob's initial child document hydration",
  );
  await bobDevice.idle();
}

async function expectLiveDocumentHydration(params: {
  readonly world: World;
  readonly socket: RealtimeSocket;
  readonly bobDevice: Device;
  readonly author: User;
  readonly document: SharedDocument;
  readonly nextText: string;
  readonly frameLabel: string;
  readonly hydrationLabel: string;
}): Promise<void> {
  const {
    author,
    bobDevice,
    document,
    frameLabel,
    hydrationLabel,
    nextText,
    socket,
    world,
  } = params;
  const beforeEdit = socket.frames.length;
  await world.editDocument(author, document, nextText);
  await socket.waitForFrame(
    beforeEdit,
    (frame) =>
      frame.type === "document_update_created" &&
      frame.documentId === document.documentId,
    frameLabel,
  );
  await until(
    async () =>
      (await localDocumentText(bobDevice, document.documentId)) === nextText,
    hydrationLabel,
  );
}

async function expectSilentDocumentEdit(
  world: World,
  socket: RealtimeSocket,
  author: User,
  document: SharedDocument,
  nextText: string,
): Promise<void> {
  const beforeEdit = socket.frames.length;
  await world.editDocument(author, document, nextText);
  await Bun.sleep(150);
  expect(
    socket.frames
      .slice(beforeEdit)
      .filter((frame) => frame.documentId === document.documentId),
  ).toEqual([]);
}

function waitForContainerFrame(
  socket: RealtimeSocket,
  from: number,
  type: string,
  containerId: string,
  label: string,
): Promise<WsFrame> {
  return socket.waitForFrame(
    from,
    (frame) =>
      frame.type === type &&
      Array.isArray(frame.containerIds) &&
      frame.containerIds.includes(containerId),
    label,
  );
}

// End-to-end realtime gateway contract (#3353 baseline): a socket's
// `known_containers` declaration installs interest only for folders the user
// holds verified read access to, live hints drive automatic device-first sync,
// moving a subfolder out of a shared tree or revoking a grant evicts interest
// and stops all later hints, and a new share delivers `shared_with_you`.
test("realtime interest authorizes only readable folders, drives live sync, and stops hints after move or revocation", async () => {
  const world = await scenario.create();
  const { alice, bob, child, privateFolder, shared } =
    await createSubtreeFolders(world);
  const privateDoc = await world.createDocument(alice, privateFolder, "secret");
  const sharedDoc = await world.createDocument(alice, shared, "shared v1");
  const childDoc = await world.createDocument(alice, child, "child v1");
  const { bobDevice, handle, socket } = await shareAndConnectLiveSocket(
    world,
    alice,
    bob,
    shared,
    child,
  );
  try {
    // Declare readable folders alongside Alice's private folder: the hub must
    // authorize only the readable subset.
    const authorized = await socket.declare([
      shared.id,
      child.id,
      privateFolder.id,
    ]);
    expect(authorized.sort()).toEqual([shared.id, child.id].sort());
    await hydrateInitialChildDocument(bobDevice, handle, childDoc);

    // Edits in Alice's private folder emit zero frames on Bob's socket.
    await expectSilentDocumentEdit(
      world,
      socket,
      alice,
      privateDoc,
      "secret v2",
    );

    // Edits in the shared child folder emit a live hint and Bob's device-first
    // scope converges automatically without any manual refresh or read call.
    await expectLiveDocumentHydration({
      author: alice,
      bobDevice,
      document: childDoc,
      frameLabel: "live document_update_created hint for childDoc",
      hydrationLabel: "Bob's device-first scope to pull live edit from hint",
      nextText: "child v2 live",
      socket,
      world,
    });

    // Moving Child out of Shared into Private evicts Child from Bob's socket;
    // subsequent edits in Child send zero hints to Bob.
    const beforeMove = socket.frames.length;
    await world.moveFolder(alice, child, privateFolder);
    await waitForContainerFrame(
      socket,
      beforeMove,
      "resync_required",
      child.id,
      "resync_required eviction for moved Child",
    );
    await expectSilentDocumentEdit(
      world,
      socket,
      alice,
      childDoc,
      "child v3 after move out",
    );

    // Revoking Bob from Shared evicts Shared from Bob's socket; subsequent
    // edits in Shared send zero hints to Bob.
    const beforeRevoke = socket.frames.length;
    await world.revoke(alice, shared, bob);
    await waitForContainerFrame(
      socket,
      beforeRevoke,
      "resync_required",
      shared.id,
      "resync_required eviction for revoked Shared",
    );
    await expectSilentDocumentEdit(
      world,
      socket,
      alice,
      sharedDoc,
      "shared v2 after revoke",
    );

    // Sharing a fresh folder notifies Bob's socket with `shared_with_you`.
    const freshShare = await world.createFolder(
      alice,
      world.root(alice),
      "Fresh Share",
    );
    const beforeNewShare = socket.frames.length;
    await world.shareWithUser(alice, freshShare, bob);
    await socket.waitForFrame(
      beforeNewShare,
      (frame) => frame.type === "shared_with_you",
      "shared_with_you notification",
    );
  } finally {
    socket.close();
  }
  expectNoSecurityIncidents(world);
}, 240_000);

// Revoking a device's session from another device immediately publishes
// `session_revoked` to that session's live WebSocket and closes it.
test("destroying a session revokes and closes its live realtime socket", async () => {
  const world = await scenario.create();
  const bob = await world.register("bob");
  const bob1 = primary(bob);
  const bob2 = await world.newDevice(bob);

  const socket = await connectRealtime(bob1);
  try {
    expect(await socket.declare([bob1.rootContainerId])).toEqual([
      bob1.rootContainerId,
    ]);
    const sessions = await bob2.sdk.session.listSessions();
    const target = sessions.find((session) => !session.isCurrent);
    if (!target) throw new Error("Expected bob1's session in listSessions");
    expect(await bob2.sdk.session.destroySession(target.id)).toBe(true);

    await until(socket.isClosed, "revoked session WebSocket to close");
    expect(socket.closedEvent()).toEqual({
      code: 1008,
      reason: "Session revoked",
    });
  } finally {
    socket.close();
  }
  expectNoSecurityIncidents(world);
}, 120_000);

// Subtree-root interest (#3353): declaring only the shared root covers nested
// descendants, scopes move-out without revealing the destination, and stops
// hints on revocation.
test("subtree-root declaration delivers descendant hints, scopes move-out, and stops on revoke", async () => {
  const world = await scenario.create();
  const { alice, bob, child, privateFolder, shared } =
    await createSubtreeFolders(world);
  const childDoc = await world.createDocument(alice, child, "child v1");
  const { bobDevice, handle, socket } = await shareAndConnectLiveSocket(
    world,
    alice,
    bob,
    shared,
    child,
  );
  try {
    // Declare ONLY the subtree root (not `child.id`), alongside Alice's private folder.
    const authorized = await socket.declare([shared.id, privateFolder.id]);
    expect(authorized).toEqual([shared.id]);
    await hydrateInitialChildDocument(bobDevice, handle, childDoc);

    // Edits in undeclared descendant `child` still reach Bob via `shared` root coverage.
    await expectLiveDocumentHydration({
      author: alice,
      bobDevice,
      document: childDoc,
      frameLabel: "descendant document_update_created hint via root coverage",
      hydrationLabel:
        "Bob's device-first scope to pull descendant edit via root coverage",
      nextText: "child v2 via root",
      socket,
      world,
    });

    // Moving `child` out of `shared` into `privateFolder` notifies `shared` via
    // `container_children_changed` without revealing `privateFolder`, and stops
    // all later hints for `child`.
    const beforeMove = socket.frames.length;
    await world.moveFolder(alice, child, privateFolder);
    const moveFrame = await waitForContainerFrame(
      socket,
      beforeMove,
      "container_children_changed",
      shared.id,
      "container_children_changed for moved descendant",
    );
    expect(JSON.stringify(moveFrame)).not.toContain(privateFolder.id);
    await expectSilentDocumentEdit(
      world,
      socket,
      alice,
      childDoc,
      "child v3 after move out",
    );

    // Revoking `shared` evicts the root and stops all subsequent hints.
    const beforeRevoke = socket.frames.length;
    await world.revoke(alice, shared, bob);
    await waitForContainerFrame(
      socket,
      beforeRevoke,
      "resync_required",
      shared.id,
      "resync_required eviction for revoked root",
    );
  } finally {
    socket.close();
  }
  expectNoSecurityIncidents(world);
}, 240_000);
