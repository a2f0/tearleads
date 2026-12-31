import { afterAll, expect, test } from "bun:test";
import { unwrapContentKeyFromContainerKek, unwrapDek } from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import type { Device } from "../../harness/device";
import { readText } from "../../harness/documentReads";
import { keepPersistentDeviceBacking } from "../../harness/engineDeviceStorage";
import { expectNoSecurityIncidents } from "../../harness/expectations";
import {
  loadBuiltinGroupIds,
  readMemberKeyEpoch,
} from "../../harness/groupKeyEpochs";
import { readServedFolder } from "../../harness/servedFolder";
import { letADayPassSinceKeyLooks } from "../../harness/sharedRotationRuns";
import { until } from "../../harness/until";
import type { Folder, SharedDocument, User } from "../../harness/world";
import { World } from "../../harness/world";

keepPersistentDeviceBacking(
  "restarts enrolled devices, inspects heldSecrets, and rewinds key-look timestamps via SQL",
);

type DirectWrap = Awaited<ReturnType<typeof readDirectWrap>>;

/** What the API holds once every rotation that a removal causes has run. */
interface AfterRemoval {
  /** The folder key that opens what is written now, wrapped for the user by name. */
  readonly folderWrap: DirectWrap;
  /** Names the removed phone's key. */
  readonly removedPhoneFingerprint: string;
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
  const served = await readServedFolder(device, folder);
  const wrap = served.containerKeks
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

/** Opens the key of `document` with the folder's key, as the API stores it. */
async function openDocumentKey(
  device: Device,
  folder: Folder,
  document: SharedDocument,
  containerKek: Uint8Array,
): Promise<Uint8Array> {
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

/**
 * Shares a folder with Bob by name, and has his laptop remove his phone, whose key opened
 * the folder. Alice is offline by then, or her install would give out new keys at once.
 */
async function removeThePhone(current: World) {
  const alice = await current.register("alice");
  const bob = await current.register("bob");
  await current.addToOrganization(alice, bob);
  const [aliceDevice] = alice.devices;
  if (!aliceDevice) throw new Error("expected alice's device");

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
  const wrapBefore = await readDirectWrap(aliceDevice, folder, bob);
  // The phone's key opens the folder, so what it cannot open later has changed.
  await unwrapDek([wrapBefore], removedPhoneKey);
  const phoneId = (await phone.sdk.session.listSessions()).find(
    (session) => session.isCurrent,
  )?.deviceId;
  if (!phoneId) throw new Error("expected the phone's device");
  await aliceDevice.idle();
  aliceDevice.setOnline(false);
  expect(await laptop.sdk.devices.remove(phoneId)).toEqual({
    personalOrgRotated: true,
    status: "removed",
    thisInstall: false,
  });
  bob.devices.splice(bob.devices.indexOf(phone), 1);
  phone.dispose();
  const survivingKey = newestUserKey(laptop);
  expect(survivingKey).not.toEqual(removedPhoneKey);
  return {
    alice,
    aliceDevice,
    bob,
    folder,
    laptop,
    removedPhoneKey,
    survivingKey,
    wrapBefore,
  };
}

test("after a device removal an administrator gives new keys to the groups and to a folder shared directly with the user", async () => {
  const current = await World.create();
  world = current;
  const {
    alice,
    aliceDevice,
    bob,
    folder,
    laptop,
    removedPhoneKey,
    survivingKey,
    wrapBefore,
  } = await removeThePhone(current);

  // Alice's install looks at the members' keys. It rotates Members to Bob's new one,
  // and then gives the folder a new key too.
  letADayPassSinceKeyLooks(aliceDevice);
  const admin = await current.restartDevice(alice, aliceDevice);
  const [, membersId] = await loadBuiltinGroupIds(admin);
  await until(
    async () => (await readMemberKeyEpoch(admin, membersId, bob.userId)) === 2,
    "alice to rotate Members to Bob's new key",
    90_000,
  );
  await until(
    async () =>
      (await readDirectWrap(admin, folder, bob)).keyFingerprint !==
      wrapBefore.keyFingerprint,
    "alice to wrap the folder for Bob's new key",
    90_000,
  );
  await admin.idle();

  const newDocument = await current.createDocument(alice, folder, "after");
  await until(
    async () =>
      (await readText(laptop, current.documentRef(newDocument))) === "after",
    "the laptop to read what was written after the removal",
  );

  // The surviving device's key opens the folder, and the folder's key the document.
  const folderWrap = await readDirectWrap(admin, folder, bob);
  const containerKek = await unwrapDek([folderWrap], survivingKey);
  await openDocumentKey(admin, folder, newDocument, containerKek);

  expectNoSecurityIncidents(current);
  afterRemoval = {
    folderWrap,
    removedPhoneFingerprint: wrapBefore.keyFingerprint,
    removedPhoneKey,
  };
}, 300_000);

// The phone ignores whom the wrap names and tries its key. Only that may fail here:
// everything it needs was read above.
test("a removed device's key opens nothing written afterwards in a folder shared directly with its user", async () => {
  if (!afterRemoval) throw new Error("the removal above did not finish");
  const { folderWrap, removedPhoneFingerprint, removedPhoneKey } = afterRemoval;
  const relabeled = { ...folderWrap, keyFingerprint: removedPhoneFingerprint };
  await expect(unwrapDek([relabeled], removedPhoneKey)).rejects.toMatchObject({
    name: "OperationError",
  });
});

// No administrator's install has looked at the folder yet. The laptop may write there, so
// it does not have to wait for one.
test("a remaining device gives a folder shared directly with its user a new key before it writes there", async () => {
  world?.dispose();
  const current = await World.create();
  world = current;
  const {
    aliceDevice,
    alice,
    bob,
    folder,
    laptop,
    removedPhoneKey,
    survivingKey,
    wrapBefore,
  } = await removeThePhone(current);
  const wrapAfterRemoval = await readDirectWrap(laptop, folder, bob);
  expect(wrapAfterRemoval.keyFingerprint).toBe(wrapBefore.keyFingerprint);

  const written = await current.createDocument(bob, folder, "from the laptop");
  const wrap = await readDirectWrap(laptop, folder, bob);
  expect(wrap.keyFingerprint).not.toBe(wrapBefore.keyFingerprint);
  const relabeled = { ...wrap, keyFingerprint: wrapBefore.keyFingerprint };
  await expect(unwrapDek([relabeled], removedPhoneKey)).rejects.toMatchObject({
    name: "OperationError",
  });
  const containerKek = await unwrapDek([wrap], survivingKey);
  await openDocumentKey(laptop, folder, written, containerKek);

  // Alice did nothing for this, and reads it.
  const reader = await current.restartDevice(alice, aliceDevice);
  await until(
    async () =>
      (await readText(reader, current.documentRef(written))) ===
      "from the laptop",
    "alice to read what the laptop wrote",
  );
  expectNoSecurityIncidents(current);
}, 300_000);
