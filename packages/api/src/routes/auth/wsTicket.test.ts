import { expect, test } from "bun:test";
import invariant from "invariant";
import { registerAuthenticatedKey } from "../../../test/helpers/auth/sessionAuthFixtures";
import { consumeWebSocketTicket } from "../../realtime/wsTicket";
import { routeApp } from "../../routeApp";

test("rejects ws-ticket requests without a session", async () => {
  const res = await routeApp.request("/auth/ws-ticket", { method: "POST" });
  expect(res.status).toBe(401);
});

test("mints a single-use ticket bound to the authenticated session", async () => {
  const { token } = await registerAuthenticatedKey();
  const res = await routeApp.request("/auth/ws-ticket", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  expect(res.status).toBe(200);

  const body = await res.json();
  invariant(typeof body.ticket === "string", "expected ticket string");
  expect(body.ticket).toMatch(/^[0-9a-f]{64}$/);

  const identity = await consumeWebSocketTicket(body.ticket);
  expect(identity).not.toBeNull();
  expect(typeof identity?.userId).toBe("string");
  expect((identity?.userId.length ?? 0) > 0).toBe(true);
  expect(typeof identity?.sessionId).toBe("string");
  expect((identity?.sessionId.length ?? 0) > 0).toBe(true);
  // The ticket is consumed by the line above; it cannot be reused.
  expect(await consumeWebSocketTicket(body.ticket)).toBeNull();
});
