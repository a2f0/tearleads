import { expect, test } from "bun:test";
import type { EngineClient, EngineClientCommand } from "../engine";
import { runEngineRemoteAuthWorkflow } from "./engineRemoteWorkflow";
import { fakeWorkflowEngine } from "./engineWorkflowFake.testFixtures";

const answer = (from: string) => ({
  data: { from },
  kind: "remoteAuthWorkflow",
  ok: true,
});

/** Starts a workflow, and gives it time to reach the engine. */
async function begin(client: EngineClient) {
  const workflow = runEngineRemoteAuthWorkflow(
    client,
    { operation: "listSessions" },
    { timeoutMs: 1_000 },
  );
  workflow.catch(() => undefined);
  await Bun.sleep(1);
  return { workflow };
}

test("a request to an engine that is gone does not take the next one's result", async () => {
  const fake = fakeWorkflowEngine({ describe: () => ({}) });
  const first = await begin(fake.client);
  fake.replace();
  const second = await begin(fake.client);
  fake.end("listSessions", answer("the new engine"));

  // The request may have reached the server, so its outcome is unknown.
  await expect(first.workflow).rejects.toMatchObject({
    errorCode: "engine_replaced_outcome_unknown",
    serverMayHaveCommitted: true,
  });
  expect(await second.workflow).toEqual({ from: "the new engine" });
});

test("a new engine's result counts although the old one used its number", async () => {
  const fake = fakeWorkflowEngine({ describe: () => ({}) });
  const before = await begin(fake.client);
  fake.end("listSessions", answer("the old engine"));
  await before.workflow;
  fake.replace();

  // It answers at once, so its reply names no request that is in flight.
  const { dispatch } = fake.client;
  fake.client.dispatch = (async (command: EngineClientCommand) => {
    const reply = await dispatch(command);
    if (reply.kind !== "syncStatus") return reply;
    const lastWorkflowResult = {
      operation: "listSessions",
      requestId: 1,
      ...answer("the new engine"),
    };
    const status = { ...reply.status, effects: [], lastWorkflowResult };
    return { ...reply, status };
  }) as typeof dispatch;
  const after = await begin(fake.client);
  expect(await after.workflow).toEqual({ from: "the new engine" });
});
