import { describe, expect, test } from "bun:test";
import {
  dispatchAsyncForwardedEngineCommand,
  type ForwardedEngineCommand,
} from "./coLocatedRustAsyncDispatch";

type Engine = Parameters<typeof dispatchAsyncForwardedEngineCommand>[0];

/** What a command asks of the engine and of sync, in order, and its answer. */
async function dispatched(
  command: ForwardedEngineCommand,
  answers: Record<string, unknown>,
) {
  const steps: unknown[] = [];
  const engine = Object.fromEntries(
    Object.entries(answers).map(([method, answer]) => [
      method,
      async (...args: unknown[]) => {
        steps.push([method, ...args]);
        return answer;
      },
    ]),
  ) as unknown as Engine;
  const result = await dispatchAsyncForwardedEngineCommand(engine, command, {
    applyStatus: (status) => steps.push(["applyStatus", status]),
    dropSignedOutWork: () => steps.push(["dropSignedOutWork"]),
    kickAfterWrite: async () => {
      steps.push(["kickAfterWrite"]);
    },
  });
  return { result, steps };
}

const STATUS = { lifecycle: "active" };

describe("the sync status that a command returns", () => {
  test("is applied and is the answer of a workflow that asks the server", async () => {
    const input = { operation: "moveContainer" } as never;
    expect(
      await dispatched(
        { input, method: "remoteContainerMutation" },
        { remoteContainerMutation: STATUS },
      ),
    ).toEqual({
      result: { kind: "syncStatus", status: STATUS },
      steps: [
        ["remoteContainerMutation", input],
        ["applyStatus", STATUS],
      ],
    } as never);
  });

  test("is applied after the work of a signed-out session is dropped", async () => {
    const run = async (operation: string) => {
      const input = { operation } as never;
      const { steps } = await dispatched(
        { input, method: "remoteAuthWorkflow" },
        { remoteAuthWorkflow: STATUS },
      );
      return steps.slice(1);
    };
    expect(await run("logout")).toEqual([
      ["dropSignedOutWork"],
      ["applyStatus", STATUS],
    ]);
    expect(await run("listSessions")).toEqual([["applyStatus", STATUS]]);
  });

  test("is applied when a deletion went to the server, and only then", async () => {
    const run = async (answer: unknown) =>
      dispatched(
        { containerId: "folder-1", method: "deleteContainer" },
        { deleteContainer: answer },
      );
    const remote = { mode: "remote", syncStatus: STATUS };
    const sent = await run(remote);
    expect(sent.steps.slice(1)).toEqual([["applyStatus", STATUS]]);
    expect(sent.result).toEqual({
      kind: "containerDeleted",
      result: remote,
    } as never);
    expect((await run({ mode: "local" })).steps).toHaveLength(1);
  });

  test("is that of a step, once sync was asked for one document", async () => {
    const { steps } = await dispatched(
      {
        documentId: "remote-1",
        ifNeeded: false,
        localId: "doc-1",
        method: "syncRequestDocumentSync",
      },
      { syncRequestDocumentSync: undefined, syncStep: STATUS },
    );
    expect(steps).toEqual([
      ["syncRequestDocumentSync", "doc-1", "remote-1", false],
      ["syncStep"],
      ["applyStatus", STATUS],
    ]);
  });
});

test("an option that is false reaches the engine, and one that is undefined does not", async () => {
  const { steps } = await dispatched(
    {
      force: false,
      localId: "doc-1",
      method: "deleteDocument",
      purgeBlobs: undefined,
    } as never,
    { deleteDocument: {} },
  );
  expect(steps).toStrictEqual([["deleteDocument", "doc-1", { force: false }]]);
});
