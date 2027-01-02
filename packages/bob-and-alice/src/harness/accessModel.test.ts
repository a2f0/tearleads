import { expect, test } from "bun:test";
import { AccessModel } from "./accessModel";

function tree() {
  const model = new AccessModel();
  for (const user of ["alice", "bob", "carol"]) model.addUser(user);
  model.addContainer({ containerId: "root", owner: "alice", parentId: null });
  model.addContainer({ containerId: "a", parentId: "root" });
  model.addContainer({ containerId: "b", parentId: "a" });
  model.addContainer({ containerId: "elsewhere", parentId: "root" });
  return model;
}

test("access is the strongest grant on any ancestor, direct or through a group", () => {
  const model = tree();
  model.addGroup("team", ["bob"]);
  model.grant("a", { kind: "group", id: "team" }, "read");
  model.grant("b", { kind: "user", id: "bob" }, "write");
  expect(model.containerLevel("bob", "a")).toBe("read");
  expect(model.containerLevel("bob", "b")).toBe("write");
  expect(model.containerLevel("alice", "b")).toBe("admin");
  expect(model.containerLevel("carol", "b")).toBeNull();

  model.revoke("b", { kind: "user", id: "bob" });
  expect(model.containerLevel("bob", "b")).toBe("read");
  model.removeGroupMember("team", "bob");
  expect(model.containerLevel("bob", "b")).toBeNull();
});

test("a move takes the subtree's inherited access with it", () => {
  const model = tree();
  model.grant("a", { kind: "user", id: "bob" }, "read");
  model.grant("elsewhere", { kind: "user", id: "carol" }, "read");
  expect(model.containerPath("b")).toEqual(["b", "a", "root"]);
  expect(model.hasMoved("b")).toBe(false);
  model.moveContainer("b", "elsewhere");
  expect(model.containerPath("b")).toEqual(["b", "elsewhere", "root"]);
  expect(["a", "b"].filter((id) => model.hasMoved(id))).toEqual(["b"]);
  expect(model.containerLevel("bob", "b")).toBeNull();
  expect(model.containerLevel("carol", "b")).toBe("read");
});

test("a purge takes a folder with all that is nowhere else", () => {
  const model = tree();
  model.grant("a", { kind: "user", id: "bob" }, "read");
  model.grant("elsewhere", { kind: "user", id: "carol" }, "read");
  model.addDocument("inside", "b", "v1");
  model.addDocument("both", "b", "v1");
  model.linkDocument("both", "elsewhere");
  model.purgeContainer("a");

  const left = ["root", "a", "b", "elsewhere"];
  expect(left.filter((id) => model.hasContainer(id))).toEqual([
    "root",
    "elsewhere",
  ]);
  expect(model.purgedFor("inside")).toEqual(new Set(["alice", "bob"]));
  expect(model.canRead("alice", "inside")).toBe(false);
  expect(model.textsVisibleWithoutAccess("bob", "inside")).toEqual(["v1"]);
  expect(model.purgedFor("both")).toBeNull();
  expect(model.documentContainers("both")).toEqual(["elsewhere"]);
  expect(model.canRead("bob", "both")).toBe(false);
  expect(() => model.purgeContainer("a")).toThrow("Unknown container");
  for (const change of [
    () => model.purgeDocument("inside"),
    () => model.linkDocument("inside", "elsewhere"),
    () => model.unlinkDocument("inside", "elsewhere"),
    () => model.attachFile("inside", { name: "late", text: "" }),
    () => model.detachFile("inside", "late"),
  ]) {
    expect(change).toThrow("is purged already");
  }
});

test("files are for current readers, and for who could read while they were there", () => {
  const model = tree();
  const file = { name: "a.txt", text: "first" };
  model.addDocument("doc", "b", "v1");
  model.attachFile("doc", file);
  expect(() => model.attachFile("doc", file)).toThrow("has a.txt already");
  model.grant("b", { kind: "user", id: "bob" }, "read");
  model.revoke("b", { kind: "user", id: "bob" });
  model.detachFile("doc", "a.txt");
  model.attachFile("doc", { name: "a.txt", text: "second" });

  expect(model.attachedFiles("doc")).toEqual([
    { name: "a.txt", text: "second" },
  ]);
  expect(model.filesVisibleWithoutAccess("bob", "doc")).toEqual([file]);
  // Who can read the note only now never had the first one.
  model.grant("b", { kind: "user", id: "carol" }, "read");
  expect(model.filesVisibleWithoutAccess("carol", "doc")).toEqual([
    { name: "a.txt", text: "second" },
  ]);
  expect(() => model.detachFile("doc", "b.txt")).toThrow("has no b.txt");
});

test("who cannot read every place of a note may not learn of its purge", () => {
  const model = tree();
  model.grant("a", { kind: "user", id: "bob" }, "read");
  model.grant("b", { kind: "user", id: "carol" }, "read");
  model.addDocument("doc", "b", "v1");
  model.linkDocument("doc", "a");
  model.purgeContainer("a");
  expect(model.purgedFor("doc")).toEqual(new Set(["alice", "bob"]));
});

test("only a move on the path of a purged note lets a device refuse the proof", () => {
  const model = tree();
  model.addContainer({ containerId: "other", parentId: "root" });
  model.addDocument("doc", "b", "v1");
  model.addDocument("kept", "b", "v1");
  // What moved before the purge is where the proof has it.
  model.moveContainer("a", "other");
  model.purgeDocument("doc");
  expect(model.mayRefusePurge("doc")).toBe(false);
  model.addContainer({ containerId: "aside", parentId: "b" });
  model.moveContainer("aside", "root");
  expect(model.mayRefusePurge("doc")).toBe(false);
  model.moveContainer("a", "root");
  expect(model.mayRefusePurge("doc")).toBe(true);
  expect(model.mayRefusePurge("kept")).toBe(false);
});

test("a reader admitted late may keep the history that predates it", () => {
  const model = tree();
  model.addDocument("doc", "b", "v1");
  model.grant("a", { kind: "user", id: "bob" }, "read");
  model.revoke("a", { kind: "user", id: "bob" });
  model.edit("doc", "alice", "v2");
  expect(model.textsVisibleWithoutAccess("bob", "doc")).toEqual(["v1"]);
});

test("edits apply only for writers, and a lost reader keeps only what it could read", () => {
  const model = tree();
  model.grant("a", { kind: "user", id: "bob" }, "read");
  model.addDocument("doc", "b", "v1");
  expect(model.edit("doc", "bob", "bob's edit")).toBe(false);
  expect(model.latestText("doc")).toBe("v1");

  model.revoke("a", { kind: "user", id: "bob" });
  expect(model.edit("doc", "alice", "v2")).toBe(true);
  expect(model.canRead("bob", "doc")).toBe(false);
  expect(model.textsVisibleWithoutAccess("bob", "doc")).toEqual(["v1"]);
  expect(model.textsVisibleWithoutAccess("carol", "doc")).toEqual([]);
});
