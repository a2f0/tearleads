import { describe, expect, test } from "bun:test";
import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import type { EngineClient } from "../engine";
import { waitForHttpSlotFree } from "./engineRemoteWorkflowMatch";

const RENEWING = new Error("[sync_http_busy] the session is being renewed");

function watchWait(busyError: Error) {
  let listener: (status: EngineWasmSyncStatus) => void = () => {};
  const client = {
    onSyncStatus(next: typeof listener) {
      listener = next;
      return () => {};
    },
  } as unknown as EngineClient;
  let finished = false;
  const done = waitForHttpSlotFree(client, undefined, busyError).then(() => {
    finished = true;
  });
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

  test("still retries soon when only another request is in the way", async () => {
    const wait = watchWait(new Error("[sync_http_busy] already in flight"));
    await Bun.sleep(60);
    expect(wait.isFinished()).toBe(true);
  });
});
