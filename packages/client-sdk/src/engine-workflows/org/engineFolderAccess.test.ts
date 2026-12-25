import { describe, expect, test } from "bun:test";
import { fakeWorkflowEngine } from "../engineWorkflowFake.testFixtures";
import { runEngineReadFolderAccess } from "./engineFolderAccess";

const OPERATION = "readFolderAccess";
const NO_CREDENTIALS = new Error(
  "[sync_error] readFolderAccess requires installed sync credentials",
);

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

/** An engine that refuses the read as long as it has no credentials. */
function engineWithFolder(hasCredentials = true, refusal = NO_CREDENTIALS) {
  let credentialsInstalled = hasCredentials;
  const fake = fakeWorkflowEngine({
    describe: () => ({
      canStartForegroundConcurrent: true,
      credentialsInstalled,
    }),
    refuses: (operation) =>
      operation === OPERATION && !credentialsInstalled ? refusal : null,
  });
  return {
    answer: (data: Readonly<Record<string, unknown>>) =>
      fake.end(OPERATION, { data, kind: "remoteContainerMutation", ok: true }),
    client: fake.client,
    dispatched: fake.dispatched,
    installCredentials() {
      credentialsInstalled = true;
      fake.emit();
    },
  };
}

type Engine = ReturnType<typeof engineWithFolder>;

async function beginRead(engine: Engine, signal?: AbortSignal) {
  const read = runEngineReadFolderAccess(engine.client, "folder-1", { signal });
  read.catch(() => undefined);
  await Bun.sleep(5);
  return { read };
}

describe("runEngineReadFolderAccess", () => {
  test("gives what the engine has checked, in the engine's order", async () => {
    const engine = engineWithFolder();
    const { read } = await beginRead(engine);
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
    const engine = engineWithFolder();
    const { read } = await beginRead(engine);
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
    const engine = engineWithFolder();
    const { read } = await beginRead(engine);
    engine.answer(answer);
    await expect(read).rejects.toThrow();
  });

  test("waits for the credentials that live sync has yet to give the engine", async () => {
    const engine = engineWithFolder(false);
    const { read } = await beginRead(engine);
    expect(engine.dispatched).toEqual([OPERATION, "syncStatus"]);
    engine.installCredentials();
    await Bun.sleep(5);
    expect(engine.dispatched).toEqual([OPERATION, "syncStatus", OPERATION]);
    engine.answer(READ);
    expect((await read).status).toBe("read");
  });

  test("ends with the refusal when its caller stops waiting for them", async () => {
    const engine = engineWithFolder(false);
    const caller = new AbortController();
    const { read } = await beginRead(engine, caller.signal);
    caller.abort();
    await expect(read).rejects.toThrow(NO_CREDENTIALS.message);
    expect(engine.dispatched).toEqual([OPERATION, "syncStatus"]);
  });

  test("does not repeat a read that failed for another reason", async () => {
    const engine = engineWithFolder(false, new Error("sync is paused"));
    const { read } = await beginRead(engine);
    await expect(read).rejects.toThrow("sync is paused");
    expect(engine.dispatched).toEqual([OPERATION]);
  });
});
