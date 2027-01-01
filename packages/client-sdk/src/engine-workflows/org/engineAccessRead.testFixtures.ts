import { expect, test } from "bun:test";
import type { EngineClient } from "../../engine";
import { fakeWorkflowEngine } from "../engineWorkflowFake.testFixtures";

/** Fake engine fixture shared by stepped access-read unit tests. */
export function createAccessReadTestEngine(
  operation: string,
  hasCredentials = true,
  refusal = new Error(
    `[sync_error] ${operation} requires installed sync credentials`,
  ),
) {
  let credentialsInstalled = hasCredentials;
  const fake = fakeWorkflowEngine({
    describe: () => ({
      canStartForegroundConcurrent: true,
      credentialsInstalled,
    }),
    refuses: (op) =>
      op === operation && !credentialsInstalled ? refusal : null,
  });
  return {
    answer: (data: Readonly<Record<string, unknown>>) =>
      fake.end(operation, { data, kind: "remoteContainerMutation", ok: true }),
    client: fake.client,
    dispatched: fake.dispatched,
    installCredentials() {
      credentialsInstalled = true;
      fake.emit();
    },
    refusal,
  };
}

export type AccessReadTestEngine = ReturnType<
  typeof createAccessReadTestEngine
>;

async function beginAccessRead<T>(
  engine: AccessReadTestEngine,
  invoke: (client: EngineClient, signal?: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
) {
  const read = invoke(engine.client, signal);
  read.catch(() => undefined);
  await Bun.sleep(5);
  return { read };
}

/** What a read makes of the engine's `answer`. */
export async function answeredAccessRead<T>(
  operation: string,
  invoke: (client: EngineClient, signal?: AbortSignal) => Promise<T>,
  answer: Readonly<Record<string, unknown>>,
): Promise<T> {
  const engine = createAccessReadTestEngine(operation);
  const { read } = await beginAccessRead(engine, invoke);
  engine.answer(answer);
  return read;
}

/** Shared credential-wait, abort, and non-retryable-error assertions. */
export function registerAccessReadCredentialTests<
  T extends { readonly status: string },
>(input: {
  readonly invoke: (client: EngineClient, signal?: AbortSignal) => Promise<T>;
  readonly operation: string;
  readonly validAnswer: Readonly<Record<string, unknown>>;
}) {
  const { invoke, operation, validAnswer } = input;

  test("waits for the credentials that live sync has yet to give the engine", async () => {
    const engine = createAccessReadTestEngine(operation, false);
    const { read } = await beginAccessRead(engine, invoke);
    expect(engine.dispatched).toEqual([operation, "syncStatus"]);
    engine.installCredentials();
    await Bun.sleep(5);
    expect(engine.dispatched).toEqual([operation, "syncStatus", operation]);
    engine.answer(validAnswer);
    expect((await read).status).toBe("read");
  });

  test("ends with the refusal when its caller stops waiting for them", async () => {
    const engine = createAccessReadTestEngine(operation, false);
    const caller = new AbortController();
    const { read } = await beginAccessRead(engine, invoke, caller.signal);
    caller.abort();
    await expect(read).rejects.toThrow(engine.refusal.message);
    expect(engine.dispatched).toEqual([operation, "syncStatus"]);
  });

  test("does not repeat a read that failed for another reason", async () => {
    const engine = createAccessReadTestEngine(
      operation,
      false,
      new Error("sync is paused"),
    );
    const { read } = await beginAccessRead(engine, invoke);
    await expect(read).rejects.toThrow("sync is paused");
    expect(engine.dispatched).toEqual([operation]);
  });
}
