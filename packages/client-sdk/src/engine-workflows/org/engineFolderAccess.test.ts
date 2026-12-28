import { describe, expect, test } from "bun:test";
import {
  beginAccessRead,
  createAccessReadTestEngine,
  registerAccessReadCredentialTests,
} from "./engineAccessRead.testFixtures";
import { runEngineReadFolderAccess } from "./engineFolderAccess";

const OPERATION = "readFolderAccess";
const invoke = (
  client: Parameters<typeof runEngineReadFolderAccess>[0],
  signal?: AbortSignal,
) => runEngineReadFolderAccess(client, "folder-1", { signal });

const LEVEL = {
  containerId: "folder-1",
  containerKeyEpoch: 2,
  containerKeyEpochId: "epoch-2",
  directGrantCount: 1,
  eventHash: "event-hash",
  keyEpochHash: "key-epoch-hash",
  keyTargetHash: "key-target-hash",
  manifestHash: "manifest-hash",
  manifestHistoryCount: 0,
  parentContainerId: null,
  parentContainerKeyEpochId: null,
  parentManifestHash: null,
  recipientTargetCount: 3,
  referencedPrincipalCount: 1,
  wrapCount: 3,
};
const GRANT = {
  accessLevel: "write",
  inherited: false,
  sourceContainerId: "folder-1",
  subjectId: "user-2",
  subjectType: "user",
};
const READ = { grants: [GRANT], levels: [LEVEL], status: "read" };

describe("runEngineReadFolderAccess", () => {
  test("gives what the engine has checked, in the engine's order", async () => {
    const engine = createAccessReadTestEngine(OPERATION);
    const { read } = await beginAccessRead(engine, invoke);
    const above = { ...LEVEL, containerId: "above-1" };
    const inherited = { ...GRANT, inherited: true, subjectId: "user-1" };
    const answer = {
      grants: [GRANT, inherited],
      levels: [above, LEVEL],
      status: "read",
    };
    engine.answer(answer);
    expect(await read).toEqual(answer as Awaited<typeof read>);
  });

  test("tells a folder that is not handed out from one nobody can open", async () => {
    const engine = createAccessReadTestEngine(OPERATION);
    const { read } = await beginAccessRead(engine, invoke);
    engine.answer({ status: "unavailable" });
    expect(await read).toEqual({ status: "unavailable" });
  });

  test.each([
    ["no status", { ...READ, status: undefined }],
    ["no list of grants", { ...READ, grants: undefined }],
    ["a grant without its level", { ...READ, grants: [{ subjectId: "x" }] }],
    [
      "an unknown access level",
      { ...READ, grants: [{ ...GRANT, accessLevel: "owner" }] },
    ],
    [
      "a grant that does not say if it is inherited",
      { ...READ, grants: [{ ...GRANT, inherited: undefined }] },
    ],
    [
      "a folder without its key epoch",
      { ...READ, levels: [{ ...LEVEL, containerKeyEpoch: null }] },
    ],
  ])("shows nothing of an answer with %s", async (_name, answer) => {
    const engine = createAccessReadTestEngine(OPERATION);
    const { read } = await beginAccessRead(engine, invoke);
    engine.answer(answer);
    await expect(read).rejects.toThrow();
  });

  registerAccessReadCredentialTests({
    invoke,
    operation: OPERATION,
    validAnswer: READ,
  });
});
