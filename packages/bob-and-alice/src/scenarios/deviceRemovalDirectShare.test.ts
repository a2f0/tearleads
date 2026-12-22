import { afterAll, expect, test } from "bun:test";
import { unwrapContentKeyFromContainerKek, unwrapDek } from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import type { Device } from "../harness/device";
import { readText } from "../harness/documentReads";
import { expectNoSecurityIncidents } from "../harness/expectations";
import {
  loadBuiltinGroupIds,
  readMemberKeyEpoch,
} from "../harness/groupKeyEpochs";
import { letADayPassSinceKeyLooks } from "../harness/sharedRotationRuns";
import { until } from "../harness/until";
import type { Folder, SharedDocument, User } from "../harness/world";
import { World } from "../harness/world";

/** What the API holds once every rotation that a removal causes has run. */
interface AfterRemoval {
  /** The key of a document that was created after the removal. */
  readonly newDocumentKey: Uint8Array;
  /** Opens the current folder key, and with it the document's, or throws. */
  readonly openNewDocumentWith: (userKey: Uint8Array) => Promise<Uint8Array>;
  /** The user key that the removed phone still holds. */
  readonly removedPhoneKey: Uint8Array;
}

let world: World | null = null;
let afterRemoval: AfterRemoval | null = null;
afterAll(() => {
  world?.dispose();
  world = null;
  afterRemoval = null;
});

function newestUserKey(device: Device): Uint8Array {
  const [key] = device.heldSecrets().userEncryptionSecretKeys;
  if (!key) throw new Error(`${device.label} holds no user key`);
  return key;
}

/** The folder key wrapped directly for `user`, as the API serves it now. */
async function readDirectWrap(device: Device, folder: Folder, user: User) {
  const { apiClient } = device.sdk.containerContents.workflowRuntime();
  apiClient.evictContainerWriterProjection(folder.id);
  const projection = await apiClient.getContainerWriterProjection(folder.id);
  const wrap = projection?.containerKeks
    .at(-1)
    ?.wraps.find(
      ({ recipientId, recipientKind }) =>
        recipientKind === "user" && recipientId === user.userId,
    );
  if (!wrap) throw device.failure(`no direct wrap for ${user.name}`);
  const text = (name: string): string => {
    const value = wrap[name];
    if (typeof value !== "string")
      throw device.failure(`the direct wrap has no ${name}`);
    return value;
  };
  return {
    keyFingerprint: text("recipientKeyFingerprint"),
    kemCipherText: base64ToBytes(text("kemCipherText")),
    wrappedKey: base64ToBytes(text("wrappedKey")),
  };
}

/**
 * Opens the key of `document` as the holder of `userKey` could with nothing but
 * what the API stores: first the folder's key, then the document's.
 */
async function openDocumentKey(
  device: Device,
  folder: Folder,
  document: SharedDocument,
  user: User,
  userKey: Uint8Array,
): Promise<Uint8Array> {
  const containerKek = await unwrapDek(
    [await readDirectWrap(device, folder, user)],
    userKey,
  );
  const { apiClient } = device.sdk.containerContents.workflowRuntime();
  apiClient.evictDocumentWriterProjection(document.documentId);
  const projection = await apiClient.getDocumentWriterProjection(
    document.documentId,
  );
  const bundle = projection?.contentKeyBundle;
  const target = bundle?.targets.find(
    ({ containerId }) => containerId === folder.id,
  );
  if (!bundle || !target)
    throw device.failure("no document key for the folder");
  return unwrapContentKeyFromContainerKek({
    binding: {
      containerId: folder.id,
      containerKeyEpochId: target.containerKeyEpochId,
      contentKeyEpoch: bundle.contentKeyEpoch,
      kind: "Document",
      objectId: document.documentId,
    },
    containerKek,
    envelope: target,
  });
}

test("after a device removal the groups are rotated, and the surviving device reads a folder shared directly with its user", async () => {
  const current = await World.create();
  world = current;
  const alice = await current.register("alice");
  const bob = await current.register("bob");
  await current.addToOrganization(alice, bob);
  const [aliceDevice] = alice.devices;
  if (!aliceDevice) throw new Error("expected alice's device");
  const [, membersId] = await loadBuiltinGroupIds(aliceDevice);

  const laptop = await current.restartDevice(bob);
  const phone = await current.restartDevice(bob, await current.newDevice(bob));

  // The folder is shared with Bob himself, and with no group he is in.
  const folder = await current.createFolder(
    alice,
    current.root(alice),
    "Shared with Bob",
  );
  const oldDocument = await current.createDocument(alice, folder, "before");
  await current.shareWithUser(alice, folder, bob);
  await until(
    async () =>
      (await readText(phone, current.documentRef(oldDocument))) === "before",
    "the phone to read the folder before its removal",
  );

  const removedPhoneKey = newestUserKey(phone);
  const phoneId = (await phone.sdk.session.listSessions()).find(
    (session) => session.isCurrent,
  )?.deviceId;
  if (!phoneId) throw new Error("expected the phone's device");
  expect(await laptop.sdk.devices.remove(phoneId)).toEqual({
    personalOrgRotated: true,
    status: "removed",
    thisInstall: false,
  });
  bob.devices.splice(bob.devices.indexOf(phone), 1);
  phone.dispose();
  const survivingKey = newestUserKey(laptop);
  expect(survivingKey).not.toEqual(removedPhoneKey);

  // Alice's install looks at the members' keys and rotates Members to Bob's new
  // one. That is every rotation the removal causes in her organization.
  await aliceDevice.idle();
  letADayPassSinceKeyLooks(aliceDevice);
  const admin = await current.restartDevice(alice, aliceDevice);
  await until(
    async () => (await readMemberKeyEpoch(admin, membersId, bob.userId)) === 2,
    "alice to rotate Members to Bob's new key",
    90_000,
  );
  await admin.idle();

  const newDocument = await current.createDocument(alice, folder, "after");
  await until(
    async () =>
      (await readText(laptop, current.documentRef(newDocument))) === "after",
    "the laptop to read what was written after the removal",
  );

  const openNewDocumentWith = (userKey: Uint8Array) =>
    openDocumentKey(admin, folder, newDocument, bob, userKey);
  // Bob's laptop keeps his earlier key too, so one of its keys opens the document.
  const opened = await Promise.allSettled(
    laptop.heldSecrets().userEncryptionSecretKeys.map(openNewDocumentWith),
  );
  const [newDocumentKey] = opened.flatMap((result) =>
    result.status === "fulfilled" ? [result.value] : [],
  );
  if (!newDocumentKey) throw new Error("no key of Bob's opens the document");

  expectNoSecurityIncidents(current);
  afterRemoval = { newDocumentKey, openNewDocumentWith, removedPhoneKey };
}, 300_000);

// https://github.com/a2f0/tearleads/issues/4262: nothing gives a folder that is
// shared directly with a user a new key when that user removes a device, so the
// removed device's key goes on opening it. The test above checks everything up to
// this, and fails if any of it does. Without its result this one ends without an
// error, which counts as a failure here.
test.failing("a removed device's key opens nothing written afterwards in a folder shared directly with its user", async () => {
  if (!afterRemoval) return;
  const { newDocumentKey, openNewDocumentWith, removedPhoneKey } = afterRemoval;
  const opened = await openNewDocumentWith(removedPhoneKey).catch(() => null);
  expect(opened).not.toEqual(newDocumentKey);
});
