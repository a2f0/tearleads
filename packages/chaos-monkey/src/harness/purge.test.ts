import { expect, spyOn, test } from "bun:test";
import { localDocumentText } from "@tearleads/bob-and-alice/harness/documentReads";
import { expectPurged } from "@tearleads/bob-and-alice/harness/purges";
import { until } from "@tearleads/bob-and-alice/harness/until";
import { applyOperation } from "./applyOperation";
import type { ChaosOperation } from "./chaosOperations";
import { named } from "./chaosState";
import { inRun } from "./runSteps.testUtils";

const VERIFY: ChaosOperation = { kind: "verify" };

function create(document: string, folder: string): ChaosOperation {
  const line = `${document}\n`;
  return { actor: "alice", document, folder, kind: "createDocument", line };
}

test("a purged note leaves every device, and an unsent edit of it stays on its own", async () => {
  await inRun([], async (state, apply) => {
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
  await inRun([], async (state, apply) => {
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

test("an admin purges a folder only if they may write where its notes stay", async () => {
  await inRun([], async (state, apply) => {
    const group = { group: "Group-1" } as const;
    await apply(
      { ...group, kind: "createGroup" },
      { ...group, kind: "addToGroup", user: "bob" },
      { ...group, folder: "Shared", kind: "shareWithGroup", level: "admin" },
      {
        actor: "alice",
        document: "note-1",
        folder: "Aux",
        kind: "linkDocument",
      },
    );
    const purge: ChaosOperation = {
      actor: "bob",
      folder: "Shared",
      kind: "purgeFolder",
    };
    expect(await applyOperation(state, purge)).toBe(false);
    await apply(
      { actor: "alice", folder: "Aux", kind: "shareWithUser", user: "bob" },
      purge,
      VERIFY,
    );
    expect([...state.documents.keys()]).toEqual(["note-1"]);
  });
}, 120_000);

/** Makes Bob an admin of both folders. */
const BOB_IS_ADMIN = [
  { group: "Group-1", kind: "createGroup" },
  { group: "Group-1", kind: "addToGroup", user: "bob" },
  ...["Shared", "Aux"].map(
    (folder) =>
      ({
        folder,
        group: "Group-1",
        kind: "shareWithGroup",
        level: "admin",
      }) as const,
  ),
] as const;

test("a folder is purged without what somebody else has just moved out", async () => {
  await inRun([], async (state, apply) => {
    const move = { actor: "alice", document: "note-1" } as const;
    await apply(...BOB_IS_ADMIN, create("note-2", "Shared"), VERIFY);
    await apply(
      { ...move, folder: "Aux", kind: "linkDocument" },
      { ...move, folder: "Shared", kind: "unlinkDocument" },
      { actor: "bob", folder: "Shared", kind: "purgeFolder" },
      VERIFY,
    );
    expect([...state.documents.keys()]).toEqual(["note-1"]);
    expect([...state.purged.documents.keys()]).toEqual(["note-2"]);
  });
}, 120_000);

test("a folder is purged without what left it for a place its admin cannot see", async () => {
  await inRun([], async (state, apply) => {
    const move = { actor: "alice", document: "note-1" } as const;
    const [group, member, shared] = BOB_IS_ADMIN;
    if (!group || !member || !shared) throw new Error("expected the steps");
    await apply(group, member, shared, create("note-2", "Shared"), VERIFY);
    await apply(
      { device: "bob", kind: "goOffline" },
      { ...move, folder: "Aux", kind: "linkDocument" },
      { ...move, folder: "Shared", kind: "unlinkDocument" },
      { device: "bob", kind: "goOnline" },
      { actor: "bob", folder: "Shared", kind: "purgeFolder" },
      VERIFY,
    );
    expect([...state.documents.keys()]).toEqual(["note-1"]);
  });
}, 120_000);

test("a folder is purged with what somebody else has just moved into it", async () => {
  await inRun([], async (state, apply) => {
    await apply(
      ...BOB_IS_ADMIN,
      create("note-2", "Aux"),
      VERIFY,
      { actor: "alice", folder: "Aux", kind: "moveFolder", parent: "Shared" },
      { actor: "bob", folder: "Shared", kind: "purgeFolder" },
      VERIFY,
    );
    expect([...state.purged.folders.keys()].sort()).toEqual(["Aux", "Shared"]);
    expect(state.documents.size).toBe(0);
  });
}, 120_000);

const MOVE: ChaosOperation = {
  actor: "alice",
  folder: "Shared",
  kind: "moveFolder",
  parent: "Aux",
};

test("a device that refuses a purge after a move has to report it", async () => {
  await inRun(
    [VERIFY],
    async ({ documents, folders, peers, purged }, apply) => {
      const { documentId } = named(documents, "note-1");
      const [device] = peers[0]?.devices ?? [];
      if (!device) throw new Error("expected bob's device");
      // Bob's device gets the proof only after it has found the folder moved, and
      // then cannot tell what came first.
      let isMoveSeen = false;
      device.transport.overrideResponses(
        ({ path }) => path === `/documents/${documentId}/purge`,
        () => (isMoveSeen ? null : new Response(null, { status: 503 })),
      );
      await apply(
        { actor: "alice", document: "note-1", kind: "purgeDocument" },
        MOVE,
      );
      const shared = named(folders, "Shared");
      const aux = named(folders, "Aux");
      const tree = await device.tree();
      await until(async () => {
        await tree.refresh();
        const nodes = tree.getSnapshot().nodes;
        return nodes.find(({ id }) => id === shared.id)?.parentId === aux.id;
      }, "bob to see the folder in its new place");
      isMoveSeen = true;
      await apply(VERIFY);
      expect([...purged.documents.keys()]).toEqual(["note-1"]);
      expect(await localDocumentText(device, documentId)).toBe("seed-0\n");
      expect(device.incidents).toEqual([]);
    },
  );
}, 120_000);

test("a move does not excuse a device that says nothing of the purge", async () => {
  await inRun([VERIFY], async ({ documents, folders, world }) => {
    const note = named(documents, "note-1");
    const [shared, aux] = ["Shared", "Aux"].map((name) => named(folders, name));
    if (!shared || !aux) throw new Error("expected both folders");
    // Only the model has it that the note was purged, and its folder moved.
    world.model.purgeDocument(note.documentId);
    world.model.moveContainer(shared.id, aux.id);
    await expect(expectPurged(world, note)).rejects.toThrow("did not learn");
  });
}, 120_000);

test("a move does not excuse a copy on a device that accepted the purge", async () => {
  await inRun([VERIFY], async ({ documents, folders, world }, apply) => {
    const note = named(documents, "note-1");
    await apply(
      { device: "bob", kind: "goOffline" },
      {
        device: "bob",
        document: "note-1",
        kind: "editDocument",
        line: "from bob\n",
      },
      { actor: "alice", document: "note-1", kind: "purgeDocument" },
      { device: "bob", kind: "goOnline" },
      VERIFY,
    );
    const ids = ["Shared", "Aux"].map((name) => named(folders, name).id);
    const [shared = "", aux = ""] = ids;
    world.model.moveContainer(shared, aux);
    await expectPurged(world, note);
    // His device keeps the note for the unsent edit alone.
    const edits = spyOn(world.refusedEdits, "on");
    edits.mockReturnValue({ lines: new Set(), texts: new Set() });
    const texts = spyOn(world.model, "textsVisibleWithoutAccess");
    texts.mockReturnValue(["seed-0\n", "seed-0\nfrom bob\n"]);
    await expect(expectPurged(world, note)).rejects.toThrow("hasCopy");
    for (const spy of [edits, texts]) spy.mockRestore();
  });
}, 120_000);

test("a file of a purged note may not be where nobody could read it", async () => {
  await inRun([VERIFY], async ({ documents, purged, world }, apply) => {
    const note = named(documents, "note-1");
    const offline = { device: "bob", kind: "goOffline" } as const;
    const file = { name: "secret", text: "for alice\n" };
    await apply(
      {
        device: "alice",
        document: "note-1",
        file: file.name,
        kind: "attachFile",
        line: file.text,
      },
      VERIFY,
      offline,
      { actor: "alice", document: "note-1", kind: "purgeDocument" },
      VERIFY,
    );
    expect(purged.documents.has("note-1")).toBe(true);
    // Bob's device is away, and has the file that he could read.
    const spy = spyOn(world.model, "filesVisibleWithoutAccess");
    spy.mockReturnValue([]);
    const isAway = ({ label }: { label: string }) => label === "bob";
    await expect(expectPurged(world, note, isAway)).rejects.toThrow("secret");
    spy.mockRestore();
  });
}, 120_000);

test("a note that is still there does not count as purged", async () => {
  await inRun([], async ({ documents, world }, apply) => {
    await apply(VERIFY);
    const note = named(documents, "note-1");
    world.model.purgeDocument(note.documentId);
    await expect(expectPurged(world, note)).rejects.toThrow(
      "did not learn that the note was purged",
    );
  });
}, 120_000);
