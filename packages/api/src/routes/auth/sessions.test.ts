import { expect, test } from "bun:test";
import type { ListSessionsResponse } from "@tearleads/validators/response";
import invariant from "invariant";
import { registerFreshKeys } from "../../../test/helpers/auth/registrationFixtures";
import { authenticateKey } from "../../../test/helpers/auth/sessionAuthFixtures";
import { routeApp } from "../../routeApp";

async function listSessions(
  token: string,
  headers?: HeadersInit,
): Promise<Response> {
  const requestHeaders = new Headers(headers);
  requestHeaders.set("Authorization", `Bearer ${token}`);

  return routeApp.request("/auth/sessions", {
    headers: requestHeaders,
  });
}

async function destroySession(
  token: string,
  sessionId: string,
): Promise<Response> {
  return routeApp.request(`/auth/sessions/${sessionId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${token}` },
  });
}

test("lists active sessions for the current user without exposing bearer tokens", async () => {
  const user = await registerFreshKeys();
  const firstToken = await authenticateKey(user);
  const secondToken = await authenticateKey(user);

  const res = await listSessions(secondToken);
  expect(res.status).toBe(200);
  const body = (await res.json()) as ListSessionsResponse;

  expect(body.sessions).toHaveLength(2);
  expect(body.sessions.some((session) => session.id === firstToken)).toBe(
    false,
  );
  expect(body.sessions.some((session) => session.id === secondToken)).toBe(
    false,
  );
  expect(body.sessions.every((session) => session.id.length === 64)).toBe(true);
  expect(body.sessions.filter((session) => session.isCurrent)).toHaveLength(1);
  expect(
    body.sessions.every(
      (session) =>
        typeof session.lastActiveAt === "string" &&
        Array.isArray(session.ipAddresses) &&
        "lastActiveIp" in session,
    ),
  ).toBe(true);
  expect(
    body.sessions.every(
      (session) => session.signingKeyFingerprint === user.fingerprint,
    ),
  ).toBe(true);
});

test("rejects malformed bearer session tokens before lookup", async () => {
  const res = await routeApp.request("/auth/sessions", {
    headers: { Authorization: "Bearer not-a-session-token" },
  });

  expect(res.status).toBe(401);
  expect(await res.json()).toEqual({ error: "Unauthorized" });
});

test("records IP activity for active sessions", async () => {
  const user = await registerFreshKeys();
  const token = await authenticateKey({
    ...user,
    headers: { "x-forwarded-for": "198.51.100.10" },
  });

  const res = await listSessions(token, {
    "x-forwarded-for": "203.0.113.9, 10.0.0.1",
  });

  expect(res.status).toBe(200);
  const body = (await res.json()) as ListSessionsResponse;
  const session = body.sessions.find((candidate) => candidate.isCurrent);
  invariant(session, "expected current session");

  expect(session.ipAddresses).toEqual(["198.51.100.10", "203.0.113.9"]);
  expect(session.lastActiveIp).toBe("203.0.113.9");
  expect(new Date(session.lastActiveAt).getTime()).toBeGreaterThanOrEqual(
    new Date(session.createdAt).getTime(),
  );
});

test("records direct client IP activity for new sessions", async () => {
  const user = await registerFreshKeys();
  const token = await authenticateKey({
    ...user,
    bindings: { directClientIp: "127.0.0.1" },
  });

  const res = await listSessions(token);

  expect(res.status).toBe(200);
  const body = (await res.json()) as ListSessionsResponse;
  const session = body.sessions.find((candidate) => candidate.isCurrent);
  invariant(session, "expected current session");

  expect(session.ipAddresses).toEqual(["127.0.0.1"]);
  expect(session.lastActiveIp).toBe("127.0.0.1");
});

test("destroys another session owned by the current user", async () => {
  const user = await registerFreshKeys();
  const firstToken = await authenticateKey(user);
  const secondToken = await authenticateKey(user);

  const before = (await (
    await listSessions(secondToken)
  ).json()) as ListSessionsResponse;
  const firstSession = before?.sessions.find((session) => !session.isCurrent);
  invariant(firstSession, "expected non-current session");

  const destroyRes = await destroySession(secondToken, firstSession.id);
  expect(destroyRes.status).toBe(200);
  expect(await destroyRes.json()).toEqual({ message: "ok" });

  const firstSessionRes = await listSessions(firstToken);
  expect(firstSessionRes.status).toBe(401);

  const after = (await (
    await listSessions(secondToken)
  ).json()) as ListSessionsResponse;
  expect(after?.sessions.map((session) => session.id)).not.toContain(
    firstSession.id,
  );
});

test("destroys the current session", async () => {
  const user = await registerFreshKeys();
  const token = await authenticateKey(user);

  const before = (await (
    await listSessions(token)
  ).json()) as ListSessionsResponse;
  const currentSession = before?.sessions.find((session) => session.isCurrent);
  invariant(currentSession, "expected current session");

  const destroyRes = await destroySession(token, currentSession.id);
  expect(destroyRes.status).toBe(200);

  const after = await listSessions(token);
  expect(after.status).toBe(401);
});

test("does not allow destroying another user's session", async () => {
  const firstUser = await registerFreshKeys();
  const secondUser = await registerFreshKeys();
  const firstToken = await authenticateKey(firstUser);
  const secondToken = await authenticateKey(secondUser);

  const secondSessions = (await (
    await listSessions(secondToken)
  ).json()) as ListSessionsResponse;
  const secondSession = secondSessions?.sessions[0];
  invariant(secondSession, "expected second user session");

  const destroyRes = await destroySession(firstToken, secondSession.id);
  expect(destroyRes.status).toBe(404);

  const secondStillActive = await listSessions(secondToken);
  expect(secondStillActive.status).toBe(200);
});
