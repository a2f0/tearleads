import { expect, test } from "bun:test";
import { Hono } from "hono";
import { get, replaceKeepTtl } from "../adapters/keyValueStore";
import { parseSessionData } from "../validators/session";
import { updateLiveSession } from "./liveSessionUpdate";
import {
  createRequireAuth,
  createSession,
  type SessionEnv,
  sessionKey,
} from "./session";
import { tieSessionToDevice } from "./sessionDevice";
import { updateSessionTwoFactorStanding } from "./sessionTwoFactorStanding";

const USER_ID = "33333333-3333-4333-8333-333333333333";
const DEVICE_ID = "55555555-5555-4555-8555-555555555555";

async function openSession(twoFactorVerified = false): Promise<string> {
  const { token } = await createSession({
    createdAt: Date.now(),
    fingerprint: "c".repeat(64),
    ipAddress: "192.0.2.1",
    twoFactorRequiredOrganizationIds: [],
    twoFactorVerified,
    userId: USER_ID,
  });
  return token;
}

async function storedSession(token: string) {
  const session = parseSessionData((await get(sessionKey(token))) ?? "");
  if (!session) throw new Error("expected a session");
  return session;
}

/** Sends a request from a new address; `meanwhile` runs while it is checked. */
async function requestDuring(
  token: string,
  meanwhile: () => Promise<unknown>,
): Promise<void> {
  const app = new Hono<SessionEnv>();
  app.use(
    "*",
    createRequireAuth(get, replaceKeepTtl, async () => {
      expect(await meanwhile()).toBe(true);
      return {
        activeDeviceIds: [DEVICE_ID],
        suspended: false,
        twoFactorEnabled: false,
        twoFactorRequiredOrganizationIds: [],
      };
    }),
  );
  app.get("/", (context) => context.json({ ok: true }));
  const response = await app.request(
    "/",
    { headers: { Authorization: `Bearer ${token}` } },
    { directClientIp: "192.0.2.2" },
  );
  expect(response.status).toBe(200);
}

test("a session keeps the device that it got while another request was checked", async () => {
  const token = await openSession();
  await requestDuring(token, () =>
    tieSessionToDevice({ deviceId: DEVICE_ID, sessionToken: token }),
  );
  expect(await storedSession(token)).toMatchObject({
    deviceId: DEVICE_ID,
    // The activity is recorded all the same.
    ipAddresses: ["192.0.2.1", "192.0.2.2"],
  });
});

test("a session keeps the two-factor standing that it got meanwhile", async () => {
  for (const twoFactorVerified of [true, false]) {
    const token = await openSession(!twoFactorVerified);
    await requestDuring(token, () =>
      updateSessionTwoFactorStanding({
        sessionToken: token,
        standing: { twoFactorRequiredOrganizationIds: [], twoFactorVerified },
      }),
    );
    expect(await storedSession(token)).toMatchObject({
      ipAddresses: ["192.0.2.1", "192.0.2.2"],
      twoFactorVerified,
    });
  }
});

test("an update gives up on a session that changes every time", async () => {
  const token = await openSession();
  const raw = await get(sessionKey(token));
  let rounds = 0;
  const update = updateLiveSession(
    sessionKey(token),
    (session) => session,
    null,
    {
      get: async () => raw,
      replaceKeepTtl: async () => {
        rounds += 1;
        return false;
      },
    },
  );
  await expect(update).rejects.toThrow("changed during every attempt");
  expect(rounds).toBe(5);
});
