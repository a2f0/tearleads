import { expect, test } from "bun:test";
import { openNote } from "@tearleads/bob-and-alice/harness/attachments";
import { until } from "@tearleads/bob-and-alice/harness/until";
import { expectFiles } from "@tearleads/bob-and-alice/harness/worldAttachments";
import { applyOperation } from "./applyOperation";
import type { ChaosOperation } from "./chaosOperations";
import { type ChaosState, createChaosState, named } from "./chaosState";
import { withChaosWorld } from "./chaosWorld";
import { filesOf } from "./fileHandlers";

const VERIFY: ChaosOperation = { kind: "verify" };
const AT = { document: "note-1" } as const;

function attach(device: string, file: string): ChaosOperation {
  const line = `${file} from ${device}\n`;
  return { ...AT, device, file, kind: "attachFile", line };
}

/** Starts a run, and gives what applies operations that must all mean something. */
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

test("files follow who may read and write the note", async () => {
  await inRun(async (state, apply) => {
    const bob = { actor: "alice", folder: "Shared", user: "bob" } as const;
    await apply(attach("bob", "first"), attach("alice", "second"), VERIFY);
    // The name is taken, and Carol has no access.
    for (const refused of [attach("alice", "first"), attach("carol", "no")]) {
      expect(await applyOperation(state, refused)).toBe(false);
    }
    await apply(
      { ...bob, kind: "revokeUser" },
      attach("alice", "third"),
      { ...AT, device: "alice", file: "first", kind: "detachFile" },
      VERIFY,
    );
    const late: ChaosOperation = {
      ...AT,
      device: "bob",
      file: "second",
      kind: "detachFile",
    };
    expect(await applyOperation(state, late)).toBe(false);
    await apply({ ...bob, kind: "shareWithUser" }, VERIFY, late, VERIFY);
    expect(filesOf(state, "note-1")).toEqual(["third"]);
  });
}, 120_000);

test("a file that is missing, damaged, or leaked fails the check", async () => {
  await inRun(async ({ documents, world }, apply) => {
    const note = named(documents, "note-1");
    const { documentId } = note;
    const check = () => expectFiles(world, note);
    await apply(attach("alice", "kept"), VERIFY);

    world.model.attachFile(documentId, { name: "never", text: "sent" });
    await expect(check()).rejects.toThrow("never");
    world.model.detachFile(documentId, "never");
    await check();

    world.model.detachFile(documentId, "kept");
    world.model.attachFile(documentId, { name: "kept", text: "other bytes" });
    await expect(check()).rejects.toThrow("other bytes");
  });
}, 180_000);

test("whoever lost access may not show a file that came later", async () => {
  await inRun(async ({ documents, peers, world }, apply) => {
    const note = named(documents, "note-1");
    const [bob] = peers;
    const device = bob?.devices[0];
    if (!bob || !device) throw new Error("expected bob's device");
    await apply(VERIFY);
    // Only the model takes his access away, so his device still gets the file.
    const subject = { id: bob.userId, kind: "user" } as const;
    world.model.revoke(note.containerId, subject);
    await apply(attach("alice", "secret"));
    const store = await openNote(world, device, note);
    await until(async () => {
      await store.requestRemoteSyncAndWait(new AbortController().signal);
      return store.getSnapshot().attachments.length > 0;
    }, "bob to get the file");
    await expect(expectFiles(world, note)).rejects.toThrow("leaked");
  });
}, 120_000);
