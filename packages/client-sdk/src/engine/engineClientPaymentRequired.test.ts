import { expect, test } from "bun:test";
import type { EngineWasmSyncStatus } from "@tearleads/core/engine-wasm";
import { openNativeMemoryEngine } from "@tearleads/core/native";
import { CoLocatedRustSyncEffectRunner } from "../sqlite/engine-worker/coLocatedRustSyncRunner";
import { createDirectEngineTransport, createEngineClient } from "./index";

const API_ORIGIN = "https://api.example.test";

const paymentRequired = (organizationId: string) =>
  Response.json(
    { error: "inactive", organizationId, reason: "billing_inactive" },
    { status: 402 },
  );

test("a client hears which organization the engine's request was refused for", async () => {
  const client = createEngineClient(
    createDirectEngineTransport(openNativeMemoryEngine(), {
      closeHostOnClose: true,
      syncNetwork: {
        createWebSocket: () => ({
          addEventListener: () => {},
          close: () => {},
          readyState: 0,
          send: () => {},
        }),
        fetchImpl: () => Promise.resolve(paymentRequired("org-2")),
      },
    }),
  );
  const unsubscribed: string[] = [];
  try {
    await client.dispatch({ method: "migrateSchema" });
    client.onPaymentRequired?.((id) => unsubscribed.push(id))();
    const heard = new Promise<string>((resolve) => {
      client.onPaymentRequired?.(resolve);
    });
    await client.dispatch({
      config: { apiOrigin: API_ORIGIN, deviceId: "dev-1", userId: "user-1" },
      method: "syncStart",
      session: { issuedAtMs: Date.now(), token: "token-1", userId: "user-1" },
    });
    expect(await heard).toBe("org-2");
    expect(unsubscribed).toEqual([]);
  } finally {
    await client.close();
  }
});

/** A runner with one request in flight, which `answer` settles. */
function runnerWithOneRequest(onPaymentRequired: (id: string) => void) {
  let answer: (response: Response) => void = () => {};
  const response = new Promise<Response>((resolve) => {
    answer = resolve;
  });
  let delivered = 0;
  const runner = new CoLocatedRustSyncEffectRunner(
    {
      runSerializedSyncCallback: async () => {
        delivered += 1;
      },
    },
    { fetchImpl: () => response, onPaymentRequired },
  );
  runner.applyStatus({
    effects: [
      {
        body: null,
        headers: [],
        method: "POST",
        requestId: 1,
        type: "sendHttp",
        url: `${API_ORIGIN}/documents`,
      },
    ],
    lifecycle: "active",
  } as unknown as EngineWasmSyncStatus);
  const settle = async (value: Response) => {
    answer(value);
    await new Promise((resolve) => setTimeout(resolve, 10));
  };
  return { delivered: () => delivered, runner, settle };
}

test("a listener that throws does not keep the refusal from the engine", async () => {
  const heard: string[] = [];
  const { delivered, runner, settle } = runnerWithOneRequest((id) => {
    heard.push(id);
    throw new Error("the host failed");
  });
  await settle(paymentRequired("org-1"));
  runner.stop();
  expect(heard).toEqual(["org-1"]);
  expect(delivered()).toBe(1);
});

test("a refusal that arrives after sync stopped is not reported", async () => {
  const heard: string[] = [];
  const { runner, settle } = runnerWithOneRequest((id) => heard.push(id));
  runner.stop();
  await settle(paymentRequired("org-1"));
  expect(heard).toEqual([]);
});
