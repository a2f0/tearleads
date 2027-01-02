import { expect, test } from "bun:test";
import { expectPurged } from "@tearleads/bob-and-alice/harness/purges";
import { applyOperation } from "./applyOperation";
import type { ChaosOperation } from "./chaosOperations";
import { type ChaosState, createChaosState, named } from "./chaosState";
import { withChaosWorld } from "./chaosWorld";

const VERIFY: ChaosOperation = { kind: "verify" };

function create(document: string, folder: string): ChaosOperation {
  const line = `${document}\n`;
  return { actor: "alice", document, folder, kind: "createDocument", line };
}

/** A run with `note-2` in Aux too, and what applies operations that all matter. */
function inRun(
  use: (
    state: ChaosState,
    apply: (...operations: readonly ChaosOperation[]) => Promise<void>,
  ) => Promise<void>,
): Promise<void> {
  return withChaosWorld(async (world, cleanups) => {
    const state = await createChaosState(world, cleanups);
    await use(state, async (...operations) => {
      for (const operation of operations) {
        const applied = await applyOperation(state, operation);
        expect({ applied, operation }).toEqual({ applied: true, operation });
      }
    });
  });
}

test("a purged note leaves every device, and an unsent edit of it stays on its own", async () => {
  await inRun(async (state, apply) => {
    await apply(create("note-2", "Shared"), VERIFY);
    await apply({ device: "bob", kind: "goOffline" });
    await apply({
      device: "bob",
      document: "note-1",
      kind: "editDocument",
      line: "from bob\n",
    });
    const purge = { actor: "alice", kind: "purgeDocument" } as const;
    await apply({ ...purge, document: "note-1" }, VERIFY);
    await apply({ ...purge, document: "note-2" }, VERIFY);
    // Nothing else gets the name of a note that is gone.
    expect(await applyOperation(state, create("note-1", "Shared"))).toBe(false);

    await apply({ device: "bob", kind: "goOnline" }, VERIFY);
    const { documentId } = named(state.purged.documents, "note-1");
    const [bob] = state.peers;
    const device = bob?.devices[0];
    if (!device) throw new Error("expected bob's device");
    expect(
      await device.sdk.documents.findLocalIdByDocumentId(documentId),
    ).not.toBeNull();
  });
}, 120_000);

test("a purged folder takes along only what is nowhere else", async () => {
  await inRun(async (state, apply) => {
    await apply(create("note-2", "Shared"), {
      actor: "alice",
      document: "note-2",
      folder: "Aux",
      kind: "linkDocument",
    });
    // It has two places, so nobody may purge the note itself.
    const purge: ChaosOperation = {
      actor: "alice",
      document: "note-2",
      kind: "purgeDocument",
    };
    expect(await applyOperation(state, purge)).toBe(false);
    await apply(VERIFY, {
      actor: "alice",
      folder: "Shared",
      kind: "purgeFolder",
    });
    expect([...state.folders.keys()]).toEqual(["Aux"]);
    expect([...state.documents.keys()]).toEqual(["note-2"]);
    expect([...state.purged.documents.keys()]).toEqual(["note-1"]);
    expect([...state.directGrants]).toEqual([]);
    await apply(VERIFY, purge, VERIFY);
  });
}, 120_000);

test("a note that is still there does not count as purged", async () => {
  await inRun(async ({ documents, world }, apply) => {
    await apply(VERIFY);
    const note = named(documents, "note-1");
    world.model.purgeDocument(note.documentId);
    await expect(expectPurged(world, note)).rejects.toThrow(
      "alice to learn that the note was purged",
    );
  });
}, 120_000);
