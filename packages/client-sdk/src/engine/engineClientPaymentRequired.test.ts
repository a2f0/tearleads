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

/** A runner with one request in flight, which `settle` answers. */
function runnerWithOneRequest(
  onPaymentRequired: (id: string) => void,
  onDelivery: () => void = () => {},
) {
  let answer: (response: Response) => void = () => {};
  const response = new Promise<Response>((resolve) => {
    answer = resolve;
  });
  const runner = new CoLocatedRustSyncEffectRunner(
    {
      runSerializedSyncCallback: async () => onDelivery(),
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
  return { runner, settle };
}

// The host answers a refusal by resetting the engine's waits. A reset that comes
// before the engine knows of the refusal does nothing.
test("the engine knows of a refusal before the host hears of it", async () => {
  const order: string[] = [];
  const { runner, settle } = runnerWithOneRequest(
    (id) => {
      order.push(id);
      throw new Error("the host failed");
    },
    () => order.push("engine"),
  );
  await settle(paymentRequired("org-1"));
  runner.stop();
  expect(order).toEqual(["engine", "org-1"]);
});

// A sign-out and going offline abort the requests without stopping the runner.
test.each(["stop", "abortInFlightFetches"] as const)(
  "a refusal is not reported after %s, also when the answer is already here",
  async (end) => {
    const heard: string[] = [];
    const early = runnerWithOneRequest((id) => heard.push(id));
    early.runner[end]();
    await early.settle(paymentRequired("org-1"));
    early.runner.stop();

    const during = runnerWithOneRequest(
      (id) => heard.push(id),
      () => during.runner[end](),
    );
    await during.settle(paymentRequired("org-1"));
    during.runner.stop();
    expect(heard).toEqual([]);
  },
);
