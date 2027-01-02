import { expect, test } from "bun:test";
import {
  expectStaysRemoved,
  userKeys,
} from "@tearleads/bob-and-alice/harness/deviceRemoval";
import { localDocumentText } from "@tearleads/bob-and-alice/harness/documentReads";
import { applyOperation } from "./applyOperation";
import type { ChaosOperation } from "./chaosOperations";
import {
  type ChaosState,
  createChaosState,
  named,
  namedUser,
} from "./chaosState";
import { withChaosWorld } from "./chaosWorld";

const VERIFY: ChaosOperation = { kind: "verify" };
const ADD_PHONE: ChaosOperation = { kind: "newDevice", user: "bob" };
const PHONE = "bob-device-2";

function edit(device: string, line: string): ChaosOperation {
  return { device, document: "note-1", kind: "editDocument", line };
}

/** Starts a run in which Bob has a phone too, and every step means something. */
function withPhone(
  use: (
    state: ChaosState,
    apply: (...operations: readonly ChaosOperation[]) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  return withChaosWorld(async (world, cleanups) => {
    const state = await createChaosState(world, cleanups);
    const apply = async (...operations: readonly ChaosOperation[]) => {
      for (const operation of operations) {
        const applied = await applyOperation(state, operation);
        expect({ applied, operation }).toEqual({ applied: true, operation });
      }
    };
    await apply(ADD_PHONE, VERIFY);
    await use(state, apply);
  });
}

test("a removed device gets nothing new, and its name is not used again", async () => {
  await withPhone(async (state, apply) => {
    await apply(
      { by: "bob", device: PHONE, kind: "removeDevice" },
      edit("alice", "after the removal\n"),
      VERIFY,
      { kind: "wipeKeyValueStore" },
      edit("bob", "after the sessions ended\n"),
      VERIFY,
      ADD_PHONE,
      VERIFY,
    );
    expect(namedUser(state, "bob").devices.map(({ label }) => label)).toEqual([
      "bob",
      "bob-device-3",
    ]);
    // It is the only one left that Bob could remove it with.
    for (const by of ["alice", PHONE]) {
      const other = { by, device: "bob", kind: "removeDevice" } as const;
      expect(await applyOperation(state, other)).toBe(false);
    }
  });
}, 120_000);

test("what a removed device had not sent stays on it", async () => {
  await withPhone(async (state, apply) => {
    await apply(
      { device: PHONE, kind: "goOffline" },
      edit(PHONE, "only on the phone\n"),
      { by: "bob", device: PHONE, kind: "removeDevice" },
      VERIFY,
      edit("alice", "after the removal\n"),
      VERIFY,
    );
    const [phone] = namedUser(state, "bob").removedDevices;
    if (!phone) throw new Error("expected the removed phone");
    const { documentId } = named(state.documents, "note-1");
    expect(await localDocumentText(phone.device, documentId)).toBe(
      "seed-0\nonly on the phone\n",
    );
  });
}, 120_000);

test("the first device can go too, and one can remove itself", async () => {
  await withPhone(async (state, apply) => {
    await apply(
      { by: PHONE, device: "bob", kind: "removeDevice" },
      { device: PHONE, kind: "dropRealtimeHub" },
      edit(PHONE, "from the phone\n"),
      VERIFY,
      ADD_PHONE,
    );
    const { devices } = namedUser(state, "bob");
    const before = devices.flatMap(userKeys);
    await apply(
      { by: "bob-device-3", device: "bob-device-3", kind: "removeDevice" },
      edit("alice", "after both\n"),
      // This is for Bob by name, so the one that is left needs his newest key.
      { actor: "alice", folder: "Aux", kind: "shareWithUser", user: "bob" },
      {
        actor: "alice",
        document: "note-2",
        folder: "Aux",
        kind: "createDocument",
        line: "for bob\n",
      },
      VERIFY,
    );
    expect(devices.map(({ label }) => label)).toEqual([PHONE]);
    const newKeys = devices
      .flatMap(userKeys)
      .filter((key) => !before.includes(key));
    expect(newKeys).toHaveLength(1);
  });
}, 120_000);

test("a device that is still signed in does not count as removed", async () => {
  await withPhone(async ({ documents, world }) => {
    const note = named(documents, "note-1");
    const bob = world.allUsers.find(({ name }) => name === "bob");
    const phone = bob?.devices[1];
    if (!bob || !phone) throw new Error("expected bob's phone");
    const knownBefore = world.model.allVisibleWithoutAccess(bob.userId);
    const removed = { device: phone, knownBefore };
    const check = () => expectStaysRemoved(world, [note], removed);
    await expect(check()).rejects.toThrow(/"isSignedOut": false/u);

    // Nor one that is signed out, but that the server would let in again.
    await phone.sdk.session.logout();
    await expect(check()).rejects.toThrow(/"signsIn": true/u);
  });
}, 120_000);

test("a removed device that shows something newer fails the check", async () => {
  await withPhone(async ({ documents, world }, apply) => {
    const note = named(documents, "note-1");
    await apply(
      edit("alice", "newer\n"),
      VERIFY,
      { by: "bob", device: PHONE, kind: "removeDevice" },
      VERIFY,
    );
    const [phone] = world.allUsers.flatMap((user) => user.removedDevices);
    if (!phone) throw new Error("expected the removed phone");
    const old = { files: [], texts: ["seed-0\n"] };
    const knownBefore = new Map([[note.documentId, old]]);
    await expect(
      expectStaysRemoved(world, [note], { ...phone, knownBefore }),
    ).rejects.toThrow("leaked");
  });
}, 120_000);
