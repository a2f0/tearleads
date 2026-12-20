import { describe, expect, test } from "bun:test";
import type {
  EngineWasmSyncStatus,
  EngineWasmSyncWorkflowResult,
} from "@tearleads/core/engine-wasm";
import type { EngineClient, EngineWorkflowPolicy } from "../engine";
import { dispatchAndAwaitWorkflowResult } from "./engineRemoteWorkflow";
import {
  EngineRemoteWorkflowError,
  isOutdatedOrganizationError,
} from "./engineRemoteWorkflowError";
import {
  waitForHttpSlotFree,
  wasDroppedWhileStarting,
} from "./engineRemoteWorkflowMatch";
import { WorkflowTimeoutError } from "./engineWorkflowTimeout";

const RENEWING = new Error("[sync_http_busy] the session is being renewed");

function watchWait(busyError: Error, policy?: EngineWorkflowPolicy) {
  let listener: (status: EngineWasmSyncStatus) => void = () => {};
  const client = {
    onSyncStatus(next: typeof listener) {
      listener = next;
      return () => {};
    },
  } as unknown as EngineClient;
  let finished = false;
  const done = waitForHttpSlotFree(client, undefined, busyError, policy).then(
    () => {
      finished = true;
    },
  );
  return {
    done,
    emit: (status: Partial<EngineWasmSyncStatus>) =>
      listener(status as EngineWasmSyncStatus),
    isFinished: () => finished,
  };
}

describe("waitForHttpSlotFree", () => {
  test("sits out a renewal that is backing off between attempts", async () => {
    const wait = watchWait(RENEWING);
    wait.emit({ pendingHttpRequestId: null, sessionStanding: "renewing" });
    await Bun.sleep(60);
    expect(wait.isFinished()).toBe(false);
    wait.emit({ pendingHttpRequestId: null, sessionStanding: "usable" });
    await wait.done;
  });

  test("wakes each workflow once its own kind of slot is free", async () => {
    // Background sync went straight on after the renewal, so a request is always
    // in flight. The refusal leaves a second to wait if no status wakes it.
    const beside = {
      canStartExclusive: false,
      canStartForegroundConcurrent: true,
      pendingHttpRequestId: 7,
      sessionStanding: "usable",
    } as const;
    const read = watchWait(RENEWING, "concurrent");
    const exclusive = watchWait(RENEWING, "exclusive");
    read.emit({ ...beside, canStartForegroundConcurrent: false });
    await Bun.sleep(5);
    expect(read.isFinished()).toBe(false);
    read.emit(beside);
    exclusive.emit(beside);
    await Bun.sleep(5);
    expect(read.isFinished()).toBe(true);
    expect(exclusive.isFinished()).toBe(false);
    exclusive.emit({ ...beside, canStartExclusive: true });
    await Bun.sleep(5);
    expect(exclusive.isFinished()).toBe(true);
  });

  test("a signed-out device goes by whether any request is in flight", async () => {
    // The engine reports that nothing can start while nobody is signed in.
    const signedOut = { authenticated: false, canStartExclusive: false };
    const wait = watchWait(new Error("[sync_http_busy] already in flight"));
    wait.emit({ ...signedOut, pendingHttpRequestId: 7 });
    await Bun.sleep(0);
    expect(wait.isFinished()).toBe(false);
    wait.emit({ ...signedOut, pendingHttpRequestId: null });
    await Bun.sleep(0);
    expect(wait.isFinished()).toBe(true);
  });

  describe("for a read whose read model is busy", () => {
    const waitForReadModel = () =>
      watchWait(
        new Error(
          "[sync_http_busy] another sync HTTP operation is already in flight for the same read model",
        ),
        "concurrent",
      );
    // The engine reports that reads can start, which is true of other reads.
    const beside = {
      authenticated: true,
      canStartForegroundConcurrent: true,
      pendingHttpRequestId: 7,
      sessionStanding: "usable",
    } as const;

    test("sits out statuses in which no request ended", async () => {
      const wait = waitForReadModel();
      wait.emit({ ...beside, activeHttpRequestIds: [7, 8] });
      wait.emit({ ...beside, activeHttpRequestIds: [7, 8] });
      wait.emit({ ...beside, activeHttpRequestIds: [7, 8, 9] });
      await Bun.sleep(5);
      expect(wait.isFinished()).toBe(false);
      wait.emit({ ...beside, activeHttpRequestIds: [8, 9] });
      await Bun.sleep(0);
      expect(wait.isFinished()).toBe(true);
    });

    test("tries at once when the first status shows nothing in flight", async () => {
      const wait = waitForReadModel();
      wait.emit({ ...beside, activeHttpRequestIds: [] });
      await Bun.sleep(0);
      expect(wait.isFinished()).toBe(true);
    });

    test("tries once nothing is in flight and the session is usable", async () => {
      const wait = waitForReadModel();
      const idle = { ...beside, activeHttpRequestIds: [] };
      wait.emit({ ...idle, sessionStanding: "renewing" });
      await Bun.sleep(0);
      expect(wait.isFinished()).toBe(false);
      wait.emit(idle);
      await Bun.sleep(0);
      expect(wait.isFinished()).toBe(true);
    });

    test("still tries again without a status", async () => {
      const wait = waitForReadModel();
      await Bun.sleep(60);
      expect(wait.isFinished()).toBe(true);
    });
  });

  test("still retries soon when only another request is in the way", async () => {
    const wait = watchWait(new Error("[sync_http_busy] already in flight"));
    await Bun.sleep(60);
    expect(wait.isFinished()).toBe(true);
  });
});

type QueryResult = Extract<
  EngineWasmSyncWorkflowResult,
  { readonly kind: "containerProjectionsQuery" }
>;

function queryResult(requestId: number, ok: boolean): QueryResult {
  return ok
    ? { kind: "containerProjectionsQuery", ok, requestId, results: [] }
    : {
        error: "sync logged out while request was in flight",
        kind: "containerProjectionsQuery",
        ok,
        requestId,
      };
}

function awaitQuery(
  client: EngineClient,
  signal?: AbortSignal,
): Promise<QueryResult> {
  return dispatchAndAwaitWorkflowResult<QueryResult>({
    client,
    command: {
      containerIds: ["ctr-1"],
      method: "syncQueryContainerProjections",
    },
    match: (workflow, expectedId): workflow is QueryResult =>
      workflow.kind === "containerProjectionsQuery" &&
      (expectedId === null || workflow.requestId === expectedId),
    operationLabel: "syncQueryContainerProjections",
    signal,
    timeoutMs: 200,
  });
}

/** A client whose dispatches return `statuses` in turn. */
function scriptedClient(
  statuses: ReadonlyArray<Partial<EngineWasmSyncStatus>>,
) {
  const listeners = new Set<(status: EngineWasmSyncStatus) => void>();
  const remaining = [...statuses];
  const client = {
    dispatch: () =>
      Promise.resolve({
        kind: "syncStatus",
        status: { effects: [], lastWorkflowResult: null, ...remaining.shift() },
      }),
    onSyncStatus(listener: (status: EngineWasmSyncStatus) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as EngineClient;
  const emit = (status: Partial<EngineWasmSyncStatus>) => {
    for (const listener of [...listeners]) {
      listener(status as EngineWasmSyncStatus);
    }
  };
  return { client, emit };
}

describe("wasDroppedWhileStarting", () => {
  const status = (lifecycle: string, ids: ReadonlyArray<number>) =>
    ({
      activeForegroundWorkflowIds: ids,
      activeHttpRequestIds: ids,
      lifecycle,
    }) as unknown as EngineWasmSyncStatus;

  test("sees a sign-out that followed the workflow's start", () => {
    const statuses = [status("active", [4]), status("logged_out", [])];
    expect(wasDroppedWhileStarting(statuses, 4)).toBe(true);
    expect(wasDroppedWhileStarting(statuses, null)).toBe(false);
  });

  test("ignores a signed-out status from before the workflow", () => {
    // A sign-in starts while signed out, and is then seen in flight.
    const statuses = [status("logged_out", []), status("logged_out", [4])];
    expect(wasDroppedWhileStarting(statuses, 4)).toBe(false);
  });
});

describe("dispatchAndAwaitWorkflowResult", () => {
  test("takes a cached answer while background sync has a request in flight", async () => {
    const answer = queryResult(9, true);
    const { client } = scriptedClient([
      { lastWorkflowResult: answer, pendingHttpRequestId: 7 },
    ]);
    expect(await awaitQuery(client)).toEqual(answer);
  });

  test("answers every caller whose workflow was cancelled", async () => {
    const { client, emit } = scriptedClient([
      { pendingHttpRequestId: 5 },
      { pendingHttpRequestId: 6 },
    ]);
    const waiting = [awaitQuery(client), awaitQuery(client)];
    await Bun.sleep(5);
    const cancelled = [queryResult(5, false), queryResult(6, false)];
    emit({
      cancelledWorkflowResults: cancelled,
      lastWorkflowResult: queryResult(5, false),
    });
    expect(await Promise.all(waiting)).toEqual(cancelled);
  });

  test("a workflow that ends too late is told apart from one that failed", async () => {
    const { client } = scriptedClient([{ pendingHttpRequestId: 5 }]);
    await expect(awaitQuery(client)).rejects.toThrow(WorkflowTimeoutError);
  });

  test("a caller that gave up takes no result", async () => {
    const unnamed = { pendingHttpRequestId: null };
    const { client, emit } = scriptedClient([unnamed, unnamed]);
    const gaveUp = new AbortController();
    const first = awaitQuery(client, gaveUp.signal);
    first.catch(() => undefined);
    const second = awaitQuery(client);
    await Bun.sleep(5);
    // The result arrives before the first caller's rejection is delivered.
    gaveUp.abort();
    emit({ lastWorkflowResult: queryResult(5, true) });
    expect(await second).toEqual(queryResult(5, true));
    await expect(first).rejects.toThrow("aborted");
  });

  test("gives one result to one caller, even within a single status", async () => {
    // Neither start names its workflow, so each caller takes any result.
    const unnamed = { pendingHttpRequestId: null };
    const { client, emit } = scriptedClient([unnamed, unnamed]);
    const taken: QueryResult[] = [];
    const callers = [awaitQuery(client), awaitQuery(client)].map((caller) =>
      caller.then((result) => taken.push(result)),
    );
    await Bun.sleep(5);
    emit({ lastWorkflowResult: queryResult(5, true) });
    await Bun.sleep(5);
    expect(taken).toEqual([queryResult(5, true)]);
    emit({ lastWorkflowResult: queryResult(6, true) });
    await Promise.all(callers);
    expect(taken).toEqual([queryResult(5, true), queryResult(6, true)]);
  });
});

test("a change is sent again only if it was certainly not made", () => {
  const refused = (message: string, serverMayHaveCommitted: boolean) =>
    isOutdatedOrganizationError(
      new EngineRemoteWorkflowError(message, {
        operation: "createGroup",
        serverMayHaveCommitted,
      }),
    );
  const behind = "the state held for organization org-1 is stale";
  expect(refused(behind, false)).toBe(true);
  expect(refused(behind, true)).toBe(false);
  expect(refused("the server refused the session", false)).toBe(false);
});
