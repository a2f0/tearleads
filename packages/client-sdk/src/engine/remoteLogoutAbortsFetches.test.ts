import { describe, expect, test } from "bun:test";
import type {
  AsyncEngineHost,
  EngineRemoteAuthWorkflowInput,
  EngineWasmSyncStatus,
} from "@tearleads/core/engine-wasm";
import { dispatchAsyncWorkflowCommand } from "../sqlite/engine-worker/coLocatedRustAsyncWorkflowDispatch";
import { createRunnerDispatchSync } from "../sqlite/engine-worker/coLocatedRustDispatchSync";
import { CoLocatedRustSyncEffectRunner } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import { wrapDirectEngineHostAsAsync } from "./directEngineTransport";
import type { DirectEngineHost } from "./engineClientTypes";

const SYNC_CONFIG = {
  apiOrigin: "https://api.example",
  appKind: "documents",
  deviceId: "d-1",
  userId: "u-1",
};

function sendHttp(requestId: number, method: string, path: string) {
  return {
    body: null,
    headers: [],
    method,
    requestId,
    type: "sendHttp",
    url: `${SYNC_CONFIG.apiOrigin}${path}`,
  };
}

function statusWith(effects: ReadonlyArray<unknown>): EngineWasmSyncStatus {
  return {
    authenticated: true,
    effects,
    lastWorkflowResult: null,
    lifecycle: "active",
    pendingHttpRequestId: null,
  } as unknown as EngineWasmSyncStatus;
}

/**
 * A runner with a stalled read in flight, and an engine that answers a workflow
 * by starting `POST /auth/logout`, or refuses it when `refuses` is set.
 */
function stalledRead(options: { readonly refuses?: boolean } = {}) {
  const sent: { readonly path: string; readonly signal: AbortSignal }[] = [];
  /** Whether the read was already aborted when each later request began. */
  const readAbortedWhenSent: boolean[] = [];
  const runner = new CoLocatedRustSyncEffectRunner(
    { runSerializedSyncCallback: () => Promise.resolve() },
    {
      fetchImpl: (url, init) => {
        const signal = init?.signal;
        if (!signal) throw new Error("request sent without a signal");
        const read = sent[0];
        if (read) readAbortedWhenSent.push(read.signal.aborted);
        sent.push({ path: new URL(url).pathname, signal });
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        });
      },
    },
  );
  runner.setActiveSyncConfig(SYNC_CONFIG, "tok-1");
  runner.applyStatus(statusWith([sendHttp(1, "GET", "/v1/slow-read")]));
  const remoteAuthWorkflow = (_input: EngineRemoteAuthWorkflowInput) => {
    if (options.refuses) throw new Error("[sync_error] sync is not active");
    return statusWith([sendHttp(2, "POST", "/auth/logout")]);
  };
  return { readAbortedWhenSent, remoteAuthWorkflow, runner, sent };
}

type Dispatch = (
  fixture: ReturnType<typeof stalledRead>,
  operation: "listSessions" | "logout",
) => Promise<unknown>;

const dispatchers: ReadonlyArray<readonly [string, Dispatch]> = [
  [
    "direct host",
    ({ remoteAuthWorkflow, runner }, operation) => {
      const asyncHost = wrapDirectEngineHostAsAsync({
        remoteAuthWorkflow,
      } as unknown as DirectEngineHost);
      return dispatchAsyncWorkflowCommand(
        asyncHost,
        { input: { operation }, method: "remoteAuthWorkflow" },
        createRunnerDispatchSync(asyncHost, runner),
      );
    },
  ],
  [
    "async host",
    ({ remoteAuthWorkflow, runner }, operation) =>
      dispatchAsyncWorkflowCommand(
        {
          remoteAuthWorkflow: async (input: EngineRemoteAuthWorkflowInput) =>
            remoteAuthWorkflow(input),
        } as unknown as AsyncEngineHost,
        { input: { operation }, method: "remoteAuthWorkflow" },
        createRunnerDispatchSync({} as unknown as AsyncEngineHost, runner),
      ),
  ],
];

describe.each(dispatchers)(
  "remote logout through the %s dispatcher",
  (_name, dispatch) => {
    test("aborts the requests it supersedes before it sends its own", async () => {
      const fixture = stalledRead();
      try {
        await dispatch(fixture, "logout");
        expect(fixture.sent.map(({ path }) => path)).toEqual([
          "/v1/slow-read",
          "/auth/logout",
        ]);
        expect(fixture.readAbortedWhenSent).toEqual([true]);
        expect(fixture.sent[1]?.signal.aborted).toBe(false);
        expect(fixture.runner.matchesActiveSyncConfig(SYNC_CONFIG)).toBe(false);
        expect(fixture.runner.matchesActiveSessionToken("tok-1")).toBe(false);
      } finally {
        fixture.runner.stop();
      }
    });

    test("leaves requests alone when the engine refuses the logout", async () => {
      const fixture = stalledRead({ refuses: true });
      try {
        await expect(dispatch(fixture, "logout")).rejects.toThrow("not active");
        expect(fixture.sent[0]?.signal.aborted).toBe(false);
        expect(fixture.runner.matchesActiveSyncConfig(SYNC_CONFIG)).toBe(true);
      } finally {
        fixture.runner.stop();
      }
    });

    test("leaves requests alone for any other auth workflow", async () => {
      const fixture = stalledRead();
      try {
        await dispatch(fixture, "listSessions");
        expect(fixture.sent[0]?.signal.aborted).toBe(false);
        expect(fixture.readAbortedWhenSent).toEqual([false]);
        expect(fixture.runner.matchesActiveSyncConfig(SYNC_CONFIG)).toBe(true);
      } finally {
        fixture.runner.stop();
      }
    });
  },
);
