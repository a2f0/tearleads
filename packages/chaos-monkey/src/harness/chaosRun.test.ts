import { expect, test } from "bun:test";
import type { ChaosOperation } from "./chaosOperations";
import { ChaosRunError, replay } from "./chaosRun";
import { withChaosWorld } from "./chaosWorld";

test("a failing run records by name what it did and what it asked for", async () => {
  const share: ChaosOperation = {
    actor: "alice",
    folder: "Aux",
    kind: "shareWithUser",
    user: "carol",
  };
  const group: ChaosOperation = { group: "Group-1", kind: "createGroup" };
  const failure = await withChaosWorld(async (world, cleanups) => {
    world.createGroup = async ({ userId }) => {
      const other = crypto.randomUUID();
      throw new Error(`${userId} has no group ${other}, only ${other}`);
    };
    return replay(world, cleanups, [
      share,
      // Nothing created this note, so the run skips the edit.
      { device: "bob", document: "note-2", kind: "editDocument", line: "b\n" },
      group,
      { kind: "verify" },
    ]).catch((error: unknown) => error);
  });
  if (!(failure instanceof ChaosRunError)) throw failure;
  const { failure: text, operations, requests } = failure.record;
  expect(text).toMatch(/^alice has no group (id-\d+), only \1$/);
  expect(operations).toEqual([share, group]);
  expect(failure.message).toEndWith(
    "1. shareWithUser(alice, Aux, carol)\n2. createGroup(Group-1)",
  );
  expect(requests[0]).toMatch(/^alice \d+ ms POST \/auth\/register 200$/);
  expect(requests.some((line) => line.startsWith("carol "))).toBe(true);
  expect(
    requests.filter((line) =>
      /^alice \d+ ms POST \/containers\/Aux\/share 200$/.test(line),
    ),
  ).toHaveLength(1);
  expect(requests.join()).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/);
}, 120_000);

test("a record tells what each failing device showed", async () => {
  const failure = await withChaosWorld(async (world, cleanups) => {
    world.createGroup = async () => {
      throw new AggregateError(
        [new Error("carol"), new Error("bob")],
        "2 failed",
      );
    };
    return replay(world, cleanups, [
      { group: "Group-1", kind: "createGroup" },
    ]).catch((error: unknown) => error);
  });
  if (!(failure instanceof ChaosRunError)) throw failure;
  expect(failure.record.failure).toBe("bob\ncarol");
}, 120_000);

test("a replay skips what names nobody and nothing it has", async () => {
  const applied = await withChaosWorld((world, cleanups) =>
    replay(world, cleanups, [
      { kind: "newDevice", user: "dave" },
      { actor: "alice", folder: "Shared", kind: "shareWithUser", user: "dave" },
      // Bob may write to this folder, but not say who else may.
      { actor: "bob", folder: "Shared", kind: "shareWithUser", user: "carol" },
      { actor: "bob", folder: "Shared", kind: "moveFolder", parent: "Aux" },
      { actor: "bob", document: "note-1", folder: "Aux", kind: "linkDocument" },
      {
        actor: "alice",
        folder: "Shared",
        kind: "moveFolder",
        parent: "Shared",
      },
      { actor: "alice", folder: "Shared", kind: "moveFolder", parent: "Root" },
      { group: "Group-1", kind: "addToGroup", user: "bob" },
      { device: "bob-device-2", kind: "restartDevice" },
      {
        actor: "bob",
        document: "note-1",
        folder: "Shared",
        kind: "unlinkDocument",
      },
      { actor: "alice", folder: "Aux", kind: "revokeUser", user: "bob" },
      // Carol never had this note, and nobody edits it in her place.
      {
        device: "carol",
        document: "note-1",
        kind: "editDocument",
        line: "c\n",
      },
    ]),
  );
  expect(applied).toEqual([{ kind: "verify" }]);
}, 120_000);

test("a replay always ends with a look at every device", async () => {
  const applied = await withChaosWorld((world, cleanups) =>
    replay(world, cleanups, [{ kind: "newDevice", user: "carol" }]),
  );
  expect(applied).toEqual([
    { kind: "newDevice", user: "carol" },
    { kind: "verify" },
  ]);
}, 120_000);
