import { expect, spyOn, test } from "bun:test";
import { SESSION_ERROR_CODES } from "@tearleads/validators/response";
import { Hono } from "hono";
import type { LiveSessionStore } from "./liveSessionUpdate";
import {
  createIsLiveUserSession,
  createRequireAuth,
  createSessionTokenIssuer,
  type SessionEnv,
} from "./session";

const TOKEN = "a".repeat(64);

function sessionApp(storedSession: string | null) {
  const app = new Hono<SessionEnv>();
  app.use(
    "*",
    createRequireAuth(
      async () => storedSession,
      async () => true,
    ),
  );
  app.get("/", (context) => context.json({ ok: true }));
  return app;
}

test("missing bearer credentials remain an uncoded terminal 401", async () => {
  const response = await sessionApp(null).request("/");

  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({ error: "Unauthorized" });
});

test("missing and invalid stored sessions request refresh with a stable code", async () => {
  for (const storedSession of [null, "not-json", "{}"] as const) {
    const response = await sessionApp(storedSession).request("/", {
      headers: { Authorization: `Bearer ${TOKEN}` },
    });

    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({
      code: SESSION_ERROR_CODES.refreshRequired,
    });
  }
});

const ACTIVE_USER_ID = "33333333-3333-4333-8333-333333333333";
const ORGANIZATION_ID = "44444444-4444-4444-8444-444444444444";

function storedSessionJson(lastActiveAt: number): string {
  return JSON.stringify({
    createdAt: lastActiveAt,
    deviceId: null,
    fingerprint: "c".repeat(64),
    id: "d".repeat(64),
    ipAddresses: [],
    lastActiveAt,
    lastActiveIp: null,
    twoFactorRequiredOrganizationIds: [],
    twoFactorVerified: false,
    userId: ACTIVE_USER_ID,
  });
}

const authorized = { headers: { Authorization: `Bearer ${TOKEN}` } };

function standing(
  suspended: boolean,
  twoFactorRequiredOrganizationIds: readonly string[] = [],
  activeDeviceIds: readonly string[] = [],
) {
  return {
    activeDeviceIds,
    deleted: false,
    suspended,
    twoFactorEnabled: false,
    twoFactorRequiredOrganizationIds,
  };
}

function activityApp(
  storedSession: string,
  recordActivityUnlessSuspended: Parameters<typeof createRequireAuth>[2],
  replaceSession: LiveSessionStore["replaceKeepTtl"] = async () => true,
) {
  const app = new Hono<SessionEnv>();
  app.use(
    "*",
    createRequireAuth(
      async () => storedSession,
      replaceSession,
      recordActivityUnlessSuspended,
    ),
  );
  app.get("/", (context) => context.json({ ok: true }));
  app.onError((_error, context) => context.json({ error: "failed" }, 500));
  return app;
}

/** A session store that keeps what is written to it. */
function recordedWrites() {
  const stored: string[] = [];
  const replace: LiveSessionStore["replaceKeepTtl"] = async (
    _key,
    _expected,
    value,
  ) => {
    stored.push(value);
    return true;
  };
  return { replace, stored };
}

test("records user activity when the session's activity advances", async () => {
  const recorded: { lastActiveAt: number; userId: string }[] = [];
  const { replace, stored } = recordedWrites();
  const before = Date.now();
  const response = await activityApp(
    storedSessionJson(0),
    async (input) => {
      recorded.push(input);
      return standing(false);
    },
    replace,
  ).request("/", authorized);

  expect(response.status).toBe(200);
  expect(recorded).toHaveLength(1);
  expect(recorded[0]?.userId).toBe(ACTIVE_USER_ID);
  expect(recorded[0]?.lastActiveAt).toBeGreaterThanOrEqual(before);
  expect(stored).toHaveLength(1);
});

test("does not record user activity while the session is fresh", async () => {
  const recorded: unknown[] = [];
  const response = await activityApp(
    storedSessionJson(Date.now()),
    async (input) => {
      recorded.push(input);
      return standing(true);
    },
  ).request("/", authorized);

  expect(response.status).toBe(200);
  expect(recorded).toEqual([]);
});

test("a failing session-store write does not fail the request", async () => {
  const consoleError = spyOn(console, "error").mockImplementation(() => {});
  try {
    const response = await activityApp(
      storedSessionJson(0),
      async () => standing(false),
      async () => {
        throw new Error("session store unavailable");
      },
    ).request("/", authorized);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(consoleError).toHaveBeenCalledTimes(1);
  } finally {
    consoleError.mockRestore();
  }
});

test("issuing a session records the login as user activity", async () => {
  const recorded: { lastActiveAt: number; userId: string }[] = [];
  const createSession = createSessionTokenIssuer(
    async () => undefined,
    async () => undefined,
    async () => undefined,
    async (input) => {
      recorded.push(input);
    },
  );

  const { sessionId, token } = await createSession({
    createdAt: 1_700_000_000_000,
    fingerprint: "c".repeat(64),
    twoFactorRequiredOrganizationIds: [],
    twoFactorVerified: false,
    userId: ACTIVE_USER_ID,
  });

  expect(token).toHaveLength(64);
  expect(sessionId).toHaveLength(64);
  expect(sessionId).not.toBe(token);
  expect(recorded).toEqual([
    { lastActiveAt: 1_700_000_000_000, userId: ACTIVE_USER_ID },
  ]);
});

test("the throttled activity path refuses a suspended user's session", async () => {
  const checked: string[] = [];
  const { replace, stored } = recordedWrites();
  const response = await activityApp(
    storedSessionJson(0),
    async ({ userId }) => {
      checked.push(userId);
      return standing(true);
    },
    replace,
  ).request("/", authorized);

  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({
    code: SESSION_ERROR_CODES.refreshRequired,
    error: "Account suspended",
  });
  expect(checked).toEqual([ACTIVE_USER_ID]);
  // Refused before session activity advances, so the next request re-checks.
  expect(stored).toEqual([]);
});

test("the throttled activity path renews an unverified session whose two-factor requirements changed", async () => {
  const { replace, stored } = recordedWrites();
  const response = await activityApp(
    storedSessionJson(0),
    async () => standing(false, [ORGANIZATION_ID]),
    replace,
  ).request("/", authorized);

  expect(response.status).toBe(401);
  expect(await response.json()).toEqual({
    code: SESSION_ERROR_CODES.refreshRequired,
    error: "Two-factor requirements changed",
  });
  expect(stored).toEqual([]);
});

test("a session that passed a second factor ignores requirement changes", async () => {
  const verified = JSON.stringify({
    ...JSON.parse(storedSessionJson(0)),
    twoFactorVerified: true,
  });
  const response = await activityApp(verified, async () =>
    standing(false, [ORGANIZATION_ID]),
  ).request("/", authorized);

  expect(response.status).toBe(200);
});

test("a failing standing check and stamp fails the request instead of admitting it", async () => {
  const response = await activityApp(storedSessionJson(0), async () => {
    throw new Error("database unavailable");
  }).request("/", authorized);

  expect(response.status).toBe(500);
});

test("the throttled activity path ends a removed device's session", async () => {
  const deviceId = "44444444-4444-4444-8444-444444444444";
  const deviceSession = JSON.stringify({
    ...JSON.parse(storedSessionJson(0)),
    deviceId,
  });
  // The removal's own session sweep missed this session.
  const removed = await activityApp(deviceSession, async () =>
    standing(false, [], []),
  ).request("/", authorized);
  expect(removed.status).toBe(401);
  expect(await removed.json()).toEqual({
    code: SESSION_ERROR_CODES.refreshRequired,
    error: "Device removed",
  });

  // A device the chain still holds, and a root session, stand.
  const active = await activityApp(deviceSession, async () =>
    standing(false, [], [deviceId]),
  ).request("/", authorized);
  expect(active.status).toBe(200);
  const root = await activityApp(storedSessionJson(0), async () =>
    standing(false, [], []),
  ).request("/", authorized);
  expect(root.status).toBe(200);
});

test("websocket liveness asks about the session's device", async () => {
  const deviceId = "55555555-5555-4555-8555-555555555555";
  const stored = JSON.stringify({
    ...JSON.parse(storedSessionJson(0)),
    deviceId,
  });
  const asked: unknown[] = [];
  const isLive = createIsLiveUserSession(
    // The id key reads the token; the token key reads the session.
    async (key) => (key.endsWith("d".repeat(64)) ? TOKEN : stored),
    async (userId, device) => {
      asked.push([userId, device]);
      return true;
    },
  );

  await expect(
    isLive({ sessionId: "d".repeat(64), userId: ACTIVE_USER_ID }),
  ).resolves.toBe(false);
  expect(asked).toEqual([[ACTIVE_USER_ID, deviceId]]);
});
