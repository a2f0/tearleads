import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { DeviceTransport, type NetworkGate } from "./transport";

test("the device proxy preserves the client authentication origin", async () => {
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) =>
      Response.json({
        url: request.url,
        authorization: request.headers.get("authorization"),
        body: await request.text(),
      }),
  });
  const transport = new DeviceTransport(upstream.url.origin);
  try {
    const response = await fetch(`${transport.origin}/auth/register?probe=1`, {
      method: "POST",
      headers: { authorization: "test-authorization" },
      body: "registration-body",
    });
    expect(await response.json()).toEqual({
      url: `${transport.origin}/auth/register?probe=1`,
      authorization: "test-authorization",
      body: "registration-body",
    });
  } finally {
    transport.dispose();
    await upstream.stop(true);
  }
});

test.each(["", "{malformed"])(
  "the device proxy forwards an invalid JSON body unchanged (%j)",
  async (body) => {
    const upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (request) =>
        new Response(await request.text(), { status: 422 }),
    });
    const transport = new DeviceTransport(upstream.url.origin);
    try {
      const response = await fetch(transport.origin, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body,
      });
      expect(response.status).toBe(422);
      expect(await response.text()).toBe(body);
      expect(transport.history).toEqual([
        { method: "POST", path: "/", body: null, status: 422 },
      ]);
    } finally {
      transport.dispose();
      await upstream.stop(true);
    }
  },
);

test("the device proxy preserves compressed HTTP response bytes", async () => {
  const text = "A sufficiently long attribution response. ".repeat(100);
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response(Bun.gzipSync(text), {
        headers: { "content-encoding": "gzip", "content-type": "text/plain" },
      }),
  });
  const transport = new DeviceTransport(upstream.url.origin);
  try {
    const response = await fetch(transport.origin);
    expect(response.headers.get("content-encoding")).toBe("gzip");
    expect(await response.text()).toBe(text);
  } finally {
    transport.dispose();
    await upstream.stop(true);
  }
});

test("the device proxy rewrites a matching JSON request and records the one sent", async () => {
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) =>
      Response.json({
        authorization: request.headers.get("authorization"),
        body: await request.json(),
      }),
  });
  const transport = new DeviceTransport(upstream.url.origin);
  transport.rewriteRequests(
    (request) => request.path === "/sync",
    (body) => ({ ...Object(body), maxPageUpdates: 1 }),
  );
  const send = async (path: string): Promise<unknown> => {
    const response = await fetch(transport.origin + path, {
      method: "POST",
      headers: {
        authorization: "test-authorization",
        "content-type": "application/json",
      },
      body: JSON.stringify({ outgoingUpdates: [] }),
    });
    return response.json();
  };
  try {
    expect(await send("/sync")).toEqual({
      authorization: "test-authorization",
      body: { maxPageUpdates: 1, outgoingUpdates: [] },
    });
    expect(await send("/other")).toEqual({
      authorization: "test-authorization",
      body: { outgoingUpdates: [] },
    });
    expect(transport.history.map(({ body }) => body)).toEqual([
      { outgoingUpdates: [] },
      { outgoingUpdates: [] },
    ]);
  } finally {
    transport.dispose();
    await upstream.stop(true);
  }
});

// A rewritten request is built anew from the SDK's. It must still end when
// its sender gives up, as an unrewritten one does: a held sync that the
// device cancelled would otherwise go on to commit upstream.
test("a rewritten request is cancelled with its sender", async () => {
  const reached = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (request) => {
      request.signal.addEventListener("abort", () => cancelled.resolve());
      reached.resolve();
      return new Promise<Response>(() => {});
    },
  });
  const transport = new DeviceTransport(upstream.url.origin);
  transport.rewriteRequests(
    () => true,
    (body) => ({ ...Object(body), maxPageUpdates: 1 }),
  );
  const sender = new AbortController();
  try {
    const sent = fetch(`${transport.origin}/sync`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outgoingUpdates: [] }),
      signal: sender.signal,
    }).then(
      () => "answered",
      () => "cancelled",
    );
    await reached.promise;
    sender.abort();
    expect(await sent).toBe("cancelled");
    const outcome = await Promise.race([
      cancelled.promise.then(() => "upstream cancelled"),
      Bun.sleep(2_000).then(() => "upstream still running"),
    ]);
    expect(outcome).toBe("upstream cancelled");
  } finally {
    transport.dispose();
    await upstream.stop(true);
  }
});

test("the device proxy overrides matching responses without calling upstream", async () => {
  let upstreamCalls = 0;
  const upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => {
      upstreamCalls += 1;
      return Response.json({ ok: true });
    },
  });
  const transport = new DeviceTransport(upstream.url.origin);
  let active = true;
  transport.overrideResponses(
    (request) => request.path === "/documents/doc-1/sync",
    () =>
      active ? Response.json({ error: "Not found" }, { status: 404 }) : null,
  );
  try {
    const refused = await fetch(`${transport.origin}/documents/doc-1/sync`, {
      method: "POST",
    });
    expect(refused.status).toBe(404);
    expect(upstreamCalls).toBe(0);

    active = false;
    const forwarded = await fetch(`${transport.origin}/documents/doc-1/sync`, {
      method: "POST",
    });
    expect(forwarded.status).toBe(200);
    expect(upstreamCalls).toBe(1);
    expect(
      transport.history.map(({ status, errorCode }) => ({ status, errorCode })),
    ).toEqual([
      { status: 404, errorCode: undefined },
      { status: 200, errorCode: undefined },
    ]);
  } finally {
    transport.dispose();
    await upstream.stop(true);
  }
});

describe("NetworkGate.wait", () => {
  let upstream: ReturnType<typeof Bun.serve>;
  let transport: DeviceTransport;
  let other: DeviceTransport;
  beforeEach(() => {
    upstream = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) =>
        new URL(request.url).pathname === "/refused"
          ? Response.json({ code: "stale", detail: "body" }, { status: 409 })
          : new Response("ok"),
    });
    transport = new DeviceTransport(upstream.url.origin, "alice");
    other = new DeviceTransport(upstream.url.origin, "bob");
  });
  afterEach(async () => {
    transport.dispose();
    other.dispose();
    await upstream.stop(true);
  });

  test("honors an explicit timeoutMs", async () => {
    const gate = transport.hold("before-request", () => true);
    await expect(gate.wait(50)).rejects.toThrow(
      "Timed out waiting for network gate before-request",
    );
  });

  test("returns the request that the awaited operation makes", async () => {
    const gate = transport.hold("before-request", () => true);
    const during = fetch(`${transport.origin}/folders`);
    expect((await gate.wait({ during })).path).toBe("/folders");
    gate.release();
    expect((await during).status).toBe(200);
  });

  // The long limit shows that neither waits for it.
  test.each([
    ["succeeded.", () => Promise.resolve("done")],
    ["failed: Error: no access", () => Promise.reject(new Error("no access"))],
  ])("fails at once if the operation has %s", async (end, operation) => {
    const gate = transport.hold("before-request", () => true);
    await expect(
      gate.wait({ during: operation(), timeoutMs: 60_000 }),
    ).rejects.toThrow(
      `The scenario never reached network gate before-request\nThe awaited operation has ${end}`,
    );
  });

  test("keeps the error of the operation as the cause", async () => {
    const gate = transport.hold("before-request", () => true);
    const cause = new Error("no access");
    const failure = await gate
      .wait({ during: Promise.reject(cause) })
      .then(String, (error: Error) => error.cause);
    expect(failure).toBe(cause);
  });

  async function dropped(path: string, phase: NetworkGate["phase"]) {
    const gate = transport.hold(phase, () => true);
    const sent = fetch(`${transport.origin}${path}`);
    await gate.wait();
    gate.drop();
    expect((await sent).status).toBe(503);
  }

  test("lists what every device sent since, without headers or bodies", async () => {
    await fetch(`${transport.origin}/earlier`);
    await dropped("/dropped-earlier", "before-request");
    const held = other.hold("before-request", () => true);
    const waiting = fetch(`${other.origin}/folders`);
    await held.wait();
    const gate = transport.hold("before-request", () => false);
    await dropped("/request", "before-request");
    await dropped("/response", "after-response");
    await fetch(`${other.origin}/refused?ticket=secret-query`);
    await fetch(`${transport.origin}/documents`, {
      method: "POST",
      headers: {
        authorization: "secret-header",
        "content-type": "application/json",
      },
      body: JSON.stringify({ key: "secret-body" }),
    });

    const message = await gate
      .wait({ during: waiting, timeoutMs: 50 })
      .then(String, (error: Error) => error.message);
    expect(message.replace(/-?\d+ ms/gu, "N ms").split("\n")).toEqual([
      "Timed out waiting for network gate before-request",
      "The awaited operation is still pending.",
      "Requests since the gate was set:",
      "  bob N ms GET /folders unanswered",
      "  alice N ms GET /request dropped",
      "  alice N ms GET /response 200 dropped",
      "  bob N ms GET /refused 409 stale",
      "  alice N ms POST /documents 200",
    ]);
    held.release();
    await waiting;
  });
});
