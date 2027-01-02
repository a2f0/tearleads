import { expect, spyOn, test } from "bun:test";
import { applyOperation } from "./applyOperation";
import type { ChaosOperation } from "./chaosOperations";
import {
  type ChaosState,
  createChaosState,
  named,
  offlineDevices,
} from "./chaosState";
import { withChaosWorld } from "./chaosWorld";
import { sendRestoredEdits } from "./restoredEdits";

const LEAVE: ChaosOperation = { device: "bob", kind: "goOffline" };
const RETURN: ChaosOperation = { device: "bob", kind: "goOnline" };
const SHARED = { actor: "alice", folder: "Shared", user: "bob" } as const;
const VERIFY: ChaosOperation = { kind: "verify" };

function edit(device: string): ChaosOperation {
  const line = `${device}\n`;
  return { device, document: "note-1", kind: "editDocument", line };
}

/**
 * Starts a run in which every device has opened the note, and gives what applies
 * operations that must all mean something.
 */
function inRun(
  use: (
    state: ChaosState,
    apply: (...operations: readonly ChaosOperation[]) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  return withChaosWorld(async (world, cleanups) => {
    const state = await createChaosState(world, cleanups);
    await applyOperation(state, VERIFY);
    await use(state, async (...operations) => {
      for (const operation of operations) {
        const applied = await applyOperation(state, operation);
        expect({ applied, operation }).toEqual({ applied: true, operation });
      }
    });
  });
}

/** The lines that everyone who may read the note must see. */
function lines({ documents, world }: ChaosState): readonly string[] {
  const { documentId } = named(documents, "note-1");
  return world.model.latestText(documentId).trim().split("\n").sort();
}

test("an edit made offline survives a restart and reaches everyone later", async () => {
  await inRun(async (state, apply) => {
    await apply(LEAVE, edit("alice"), edit("bob"), VERIFY);
    await apply({ device: "bob", kind: "restartDevice" }, VERIFY);
    expect(offlineDevices(state).map(({ label }) => label)).toEqual(["bob"]);
    expect(lines(state)).toEqual(["alice"]);
    await apply(RETURN);
    expect(lines(state)).toEqual(["alice", "bob"]);
    await apply(VERIFY);
  });
}, 120_000);

test("an edit made offline waits for the access its user lost meanwhile", async () => {
  await inRun(async (state, apply) => {
    await apply(LEAVE, edit("bob"), { ...SHARED, kind: "revokeUser" });
    await apply(edit("alice"), RETURN, VERIFY);
    expect(lines(state)).not.toContain("bob");
    await apply({ ...SHARED, kind: "shareWithUser" });
    expect(lines(state)).toContain("bob");
    await apply(VERIFY);
  });
}, 120_000);

test("an edit made offline goes to where its folder moved meanwhile", async () => {
  await inRun(async (state, apply) => {
    const move = {
      actor: "alice",
      folder: "Shared",
      kind: "moveFolder",
    } as const;
    await apply(LEAVE, edit("bob"), { ...move, parent: "Aux" }, RETURN);
    expect(lines(state)).toContain("bob");
    await apply(VERIFY);
  });
}, 120_000);

test("a device may not hold an edit of a note that did not move", async () => {
  await inRun(async (state, apply) => {
    await apply(LEAVE, edit("bob"), {
      actor: "alice",
      folder: "Shared",
      kind: "moveFolder",
      parent: "Aux",
    });
    const { world } = state;
    const moved = spyOn(world.model, "hasMoved").mockReturnValue(false);
    await expect(applyOperation(state, RETURN)).rejects.toThrow("did not move");
    moved.mockRestore();
    await sendRestoredEdits(world, named(state.documents, "note-1"));
    expect(lines(state)).toContain("bob");
  });
}, 120_000);

test("an offline device only edits, and the one that runs the organization stays", async () => {
  await inRun(async (state, apply) => {
    const refuses = async (operation: ChaosOperation) =>
      expect(await applyOperation(state, operation)).toBe(false);
    await refuses({ device: "alice", kind: "goOffline" });
    await refuses(RETURN);
    await apply(LEAVE);
    await refuses(LEAVE);
    await refuses({ device: "bob", kind: "dropRealtimeHub" });
    await refuses({
      actor: "bob",
      document: "note-2",
      folder: "Shared",
      kind: "createDocument",
      line: "bob\n",
    });
    // What ends every session does not wait for a device that cannot notice.
    await apply({ kind: "wipeKeyValueStore" }, edit("bob"), RETURN, VERIFY);
    expect(lines(state)).toContain("bob");
  });
}, 120_000);
