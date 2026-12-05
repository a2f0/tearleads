import { afterEach, expect, test } from "bun:test";
import type { Device } from "../harness/device";
import { readDocument, readText } from "../harness/documentReads";
import { expectNoSecurityIncidents } from "../harness/expectations";
import { World } from "../harness/world";

const COVERAGE_CONFLICT = "document_sync_checkpoint_coverage_conflict";

function responseCode(body: unknown): unknown {
  return typeof body === "object" && body !== null
    ? Reflect.get(body, "code")
    : undefined;
}

function hasOutgoingUpdates(body: unknown): boolean {
  if (typeof body !== "object" || body === null) return false;
  const updates = Reflect.get(body, "outgoingUpdates");
  return Array.isArray(updates) && updates.length > 0;
}

function hasBaselineSegment(body: unknown): boolean {
  if (typeof body !== "object" || body === null) return false;
  const updates = Reflect.get(body, "outgoingUpdates");
  return (
    Array.isArray(updates) &&
    updates.some(
      (update) =>
        typeof update === "object" &&
        update !== null &&
        Reflect.get(update, "baselineId") !== undefined,
    )
  );
}

function hasSealedKeyringHeal(body: unknown): boolean {
  if (typeof body !== "object" || body === null) return false;
  const bundle = Reflect.get(body, "contentKeyBundle");
  return (
    typeof bundle === "object" &&
    bundle !== null &&
    Reflect.get(bundle, "sealedKeyring") !== undefined
  );
}

/**
 * Write-bearing document sync posts after `from` (excluding read-only pulls).
 * With DEK-keyring healing, a writer behind the committed frontier heals on
 * its first write request with a sealed keyring, no rotation baseline, and no
 * `document_sync_checkpoint_coverage_conflict` refusal.
 */
function writeSyncExchanges(device: Device, from: number, path?: string) {
  return device.transport.history
    .slice(from)
    .filter(
      (exchange) =>
        exchange.method === "POST" &&
        (path === undefined
          ? /^\/documents\/[^/]+\/sync$/.test(exchange.path)
          : exchange.path === path) &&
        hasOutgoingUpdates(exchange.body),
    )
    .map(({ body, responseBody, status }) => ({
      baseline: hasBaselineSegment(body),
      code: responseCode(responseBody),
      sealedKeyring: hasSealedKeyringHeal(body),
      status,
    }));
}

function hasCoverageConflict(device: Device, from: number): boolean {
  return device.transport.history
    .slice(from)
    .some(
      ({ responseBody }) => responseCode(responseBody) === COVERAGE_CONFLICT,
    );
}

async function folderName(device: Device, folderId: string) {
  const tree = await device.tree();
  await tree.refresh();
  await device.idle();
  return tree.getSnapshot().nodes.find((node) => node.id === folderId)?.name;
}

let world: World | null = null;
afterEach(() => {
  world?.dispose();
  world = null;
});

// Bob edits offline. Meanwhile Carol writes and is then revoked, which rotates
// the folder key and leaves the document's content-key bundle stale. Nobody
// heals it before Bob returns, so Bob's queued edit must heal it, and his
// history lacks Carol's committed update.
test("a writer behind the committed frontier heals a stale bundle directly with a DEK keyring", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  const carol = await world.register("carol");
  await world.addToOrganization(alice, bob);
  await world.addToOrganization(alice, carol);
  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  const document = await world.createDocument(alice, folder, "v1");
  await world.shareWithUser(alice, folder, bob);
  await world.shareWithUser(alice, folder, carol);
  const ref = world.documentRef(document);

  const device = bob.devices[0];
  if (!device) throw new Error("Expected Bob's device");
  const store = await readDocument(device, ref);
  if (!store) throw device.failure("cannot open the document");
  await device.idle();
  device.setOnline(false);
  store.updateRuntime(device.sdk.documents.workflowRuntime(folder.id));
  await store.setText("v1 and Bob's offline edit");

  await world.editDocument(carol, document, "Carol's edit");
  await world.revoke(alice, folder, carol);

  const beforeReconnect = device.transport.history.length;
  device.setOnline(true);
  store.updateRuntime(device.sdk.documents.workflowRuntime(folder.id));
  await store
    .requestRemoteSyncAndWait(new AbortController().signal)
    .catch(() => false);
  await device.idle();

  expect(hasCoverageConflict(device, beforeReconnect)).toBe(false);
  expect(
    writeSyncExchanges(
      device,
      beforeReconnect,
      `/documents/${document.documentId}/sync`,
    ),
  ).toContainEqual({
    baseline: false,
    code: undefined,
    sealedKeyring: true,
    status: 200,
  });
  expect(
    (
      await device.sdk.containerContents.documentQueries().listPendingWrites()
    ).some((row) => row.remoteId === document.documentId),
  ).toBe(false);

  // Bob's edit and Carol's both reached the server: a fresh device reads the
  // merge Bob holds.
  const merged = store.getSnapshot().text;
  expect(merged).toContain("Bob's offline edit");
  const freshOwner = await world.newDevice(alice);
  expect(await readText(freshOwner, ref)).toBe(merged);
  expectNoSecurityIncidents(world);
}, 120_000);

// The same wait on a folder's metadata: Bob renames the folder offline, Carol
// renames it and is revoked, and Bob's queued rename has to heal the
// metadata's stale bundle from a history that lacks Carol's rename.
test("a folder rename behind the committed frontier heals directly with a DEK keyring", async () => {
  world = await World.create();
  const alice = await world.register("alice");
  const bob = await world.register("bob");
  const carol = await world.register("carol");
  await world.addToOrganization(alice, bob);
  await world.addToOrganization(alice, carol);
  const folder = await world.createFolder(alice, world.root(alice), "Shared");
  await world.shareWithUser(alice, folder, bob);
  await world.shareWithUser(alice, folder, carol);
  const device = bob.devices[0];
  const other = carol.devices[0];
  if (!device || !other) throw new Error("Expected Bob's and Carol's devices");
  await device.holdFolder(folder.id);
  await other.holdFolder(folder.id);

  device.setOnline(false);
  expect(
    await (await device.tree()).renameContainer(folder.id, "Bob's name"),
  ).not.toBeNull();
  expect(
    await (await other.tree()).renameContainer(folder.id, "Carol's name"),
  ).not.toBeNull();
  await other.idle();
  await world.revoke(alice, folder, carol);

  const beforeReconnect = device.transport.history.length;
  device.setOnline(true);
  await (await device.tree()).refresh();
  await device.idle();

  expect(hasCoverageConflict(device, beforeReconnect)).toBe(false);
  expect(writeSyncExchanges(device, beforeReconnect)).toContainEqual({
    baseline: false,
    code: undefined,
    sealedKeyring: true,
    status: 200,
  });

  // Both renames reached the server, so every device settles on one name.
  const fresh = await world.newDevice(alice);
  await fresh.holdFolder(folder.id);
  const settled = await folderName(fresh, folder.id);
  if (!settled) throw fresh.failure("the folder has no name");
  expect(["Bob's name", "Carol's name"]).toContain(settled);
  expect(await folderName(device, folder.id)).toBe(settled);
  expectNoSecurityIncidents(world);
}, 120_000);
