import { expect, test } from "bun:test";
import type { ChaosOperation } from "./chaosOperations";
import { parseReplay } from "./replayFile";

const failure = "bob: shows nothing";
const parse = (...operations: readonly unknown[]) =>
  parseReplay(JSON.stringify({ failure, operations }));

test("reads back what a run saves", () => {
  const operations: readonly ChaosOperation[] = [
    { actor: "alice", folder: "Shared", kind: "shareWithUser", user: "carol" },
    { kind: "verify" },
  ];
  expect(parse(...operations).operations).toEqual([...operations]);
});

test.each([
  ["an unknown kind", { kind: "formatDisk" }],
  ["a name every object has", { kind: "toString" }],
  ["a missing name", { folder: "Shared", kind: "shareWithUser" }],
  ["a name too many", { kind: "verify", user: "bob" }],
  ["a name that is no text", { kind: "newDevice", user: 1 }],
  [
    "an access level that does not exist",
    {
      folder: "Shared",
      group: "Group-1",
      kind: "shareWithGroup",
      level: "all",
    },
  ],
])("refuses an operation with %s", (_, operation) => {
  expect(() => parse({ kind: "verify" }, operation)).toThrow("Operation 2");
});

test("refuses a replay that does not say how it failed", () => {
  expect(() => parseReplay('{"operations": []}')).toThrow("how its run failed");
});
