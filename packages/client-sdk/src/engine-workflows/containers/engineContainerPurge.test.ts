import { expect, test } from "bun:test";
import type { EngineClient, EngineClientCommand } from "../../engine";
import type { PurgeProgress } from "../../stores/container-contents/types";
import { runWithPolicy } from "../engineRemoteWorkflow";
import { WorkflowTimeoutError } from "../engineRemoteWorkflowError";
import { fakeWorkflowEngine } from "../engineWorkflowFake.testFixtures";
import { runEngineContainerPurge } from "./engineContainerPurge";

type RunEnd = Readonly<Record<string, unknown>>;

/**
 * A run that purged `purged` documents and kept `kept`, with `left` to go, as
 * `continuation` says.
 */
function ran(
  purged: number,
  kept: number,
  left: number,
  continuation = `${left} left`,
): RunEnd {
  return {
    data: {
      continuation: left > 0 ? continuation : null,
      deletedContainerIds: [],
      keptContainerIds: [],
      keptDocumentCount: kept,
      notReachedCount: left,
      purgedDocumentCount: purged,
      unlinkedDocumentCount: 0,
    },
    ok: true,
  };
}

const emptyTrash = { method: "emptyTrash", trashContainerId: "trash" } as const;

/**
 * An engine whose runs end one after the other as `ends` says. `refuses` is asked
 * whenever one is about to start.
 */
function engineWith(
  ends: readonly RunEnd[],
  refuses: () => Error | null = () => null,
) {
  const fake = fakeWorkflowEngine({
    refuses,
    describe: (active) => ({
      canStartExclusive: active.size === 0,
      canStartForegroundConcurrent: true,
    }),
  });
  const pending = [...ends];
  const continuations: (string | undefined)[] = [];
  const steps: string[] = [];
  const client: EngineClient = {
    ...fake.client,
    async dispatch(command: EngineClientCommand) {
      const response = await fake.client.dispatch(command);
      if (command.method === "emptyTrash") {
        continuations.push(command.continuation);
        steps.push("run");
        const end = pending.shift();
        if (!end) throw new Error("started a run that nothing was left for");
        queueMicrotask(() =>
          fake.end("emptyTrash", { kind: "containerDeletePurge", ...end }),
        );
      }
      return response;
    },
  };
  const progress: PurgeProgress[] = [];
  const stop = new AbortController();
  const empty = (onProgress?: () => void) =>
    runEngineContainerPurge(
      {
        client,
        refreshLocalContainers: async () => {
          steps.push("refresh");
        },
      },
      emptyTrash,
      {
        onProgress: (next) => {
          progress.push(next);
          onProgress?.();
        },
        signal: stop.signal,
      },
    );
  return { client, continuations, empty, progress, steps, stop };
}

test("one deletion goes on until nothing is left", async () => {
  const engine = engineWith([ran(28, 0, 42), ran(28, 0, 14), ran(14, 0, 0)]);
  expect(await engine.empty()).toBe(true);
  expect(engine.continuations).toEqual([undefined, "42 left", "14 left"]);
  // What a run deleted is gone from the screen before the next one starts.
  expect(engine.steps).toEqual([
    "run",
    "refresh",
    "run",
    "refresh",
    "run",
    "refresh",
  ]);
  expect(engine.progress).toEqual([
    { completedCount: 28, failedCount: 0, totalCount: 70 },
    { completedCount: 56, failedCount: 0, totalCount: 70 },
    { completedCount: 70, failedCount: 0, totalCount: 70 },
  ]);
});

test("something kept by an early run is still reported at the end", async () => {
  // The first run deletes nothing, which does not stop the deletion.
  const engine = engineWith([ran(0, 28, 10), ran(10, 0, 0)]);
  expect(await engine.empty()).toBe(false);
  expect(engine.continuations).toEqual([undefined, "10 left"]);
  expect(engine.progress.at(-1)).toEqual({
    completedCount: 10,
    failedCount: 28,
    totalCount: 38,
  });
});

test("a deletion that gets no further ends", async () => {
  const engine = engineWith([ran(0, 0, 10), ran(0, 0, 10)]);
  expect(await engine.empty()).toBe(false);
  expect(engine.continuations).toHaveLength(2);
});

test("a document that takes several runs to leave its folders is finished", async () => {
  const engine = engineWith([
    ran(0, 0, 10, "30 unlinked"),
    ran(0, 0, 10, "60 unlinked"),
    ran(10, 0, 0),
  ]);
  expect(await engine.empty()).toBe(true);
  expect(engine.continuations).toEqual([
    undefined,
    "30 unlinked",
    "60 unlinked",
  ]);
});

test("a stopped deletion finishes its run and starts no other", async () => {
  const engine = engineWith([ran(28, 0, 2)]);
  expect(await engine.empty(() => engine.stop.abort())).toBe(false);
  // The progress lets the Explorer say how much is gone.
  expect(engine.steps).toEqual(["run", "refresh"]);
  expect(engine.progress).toEqual([
    { completedCount: 28, failedCount: 0, totalCount: 30 },
  ]);
});

test("a deletion that was stopped before it began deletes nothing", async () => {
  const engine = engineWith([]);
  engine.stop.abort();
  expect(await engine.empty()).toBe(false);
  expect(engine.steps).toEqual([]);
});

test("a deletion that is stopped behind another action deletes nothing", async () => {
  const engine = engineWith([]);
  const other = Promise.withResolvers<void>();
  const before = runWithPolicy(engine.client, emptyTrash, () => other.promise);
  const emptied = engine.empty();
  engine.stop.abort();
  other.resolve();
  await before;
  expect(await emptied).toBe(false);
  expect(engine.steps).toEqual([]);
});

test("a deletion that is stopped while the engine is busy is not tried again", async () => {
  const refusals = [new Error("sync_http_busy")];
  const engine = engineWith([], () => {
    engine.stop.abort();
    return refusals.pop() ?? null;
  });
  expect(await engine.empty()).toBe(false);
  expect(engine.steps).toEqual([]);
});

test("a deletion that is stopped during a run still says what the run did", async () => {
  const engine = engineWith([ran(28, 0, 2)], () => {
    engine.stop.abort();
    // Nor does it wait for an action that the user began meanwhile.
    void runWithPolicy(engine.client, emptyTrash, () => new Promise(() => {}));
    return null;
  });
  expect(await engine.empty()).toBe(false);
  expect(engine.progress).toEqual([
    { completedCount: 28, failedCount: 0, totalCount: 30 },
  ]);
});

test("a run that fails ends the deletion after what was done is shown", async () => {
  const engine = engineWith([
    ran(28, 0, 2),
    { error: "lost", errorCode: "network_error", ok: false },
  ]);
  await expect(engine.empty()).rejects.toThrow();
  expect(engine.steps).toEqual(["run", "refresh", "run"]);
});

test("a run that nobody waits for any longer is not reported as a failure", async () => {
  const purgeThat = async (error: Error) => {
    let unanswered = 0;
    const purge = runEngineContainerPurge(
      {
        client: {
          ...fakeWorkflowEngine({ describe: () => ({}) }).client,
          dispatch: () => Promise.reject(error),
        },
        refreshLocalContainers: async () => {},
      },
      emptyTrash,
      {
        onUnanswered: () => {
          unanswered += 1;
        },
      },
    );
    await expect(purge).rejects.toThrow(error);
    return unanswered;
  };
  expect(await purgeThat(new WorkflowTimeoutError("emptyTrash", 1))).toBe(1);
  expect(await purgeThat(new Error("lost"))).toBe(0);
});
