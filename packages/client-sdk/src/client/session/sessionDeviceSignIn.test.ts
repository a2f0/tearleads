import { expect, test } from "bun:test";
import { createMockRequestFailure } from "@tearleads/test-utils";
import { setGeneratedIdentity } from "../../../test/helpers/data/clientTestSupport";
import { createApi, createSessionHarness } from "./session.testFixtures";
import type { DeviceEnroller } from "./sessionTypes";

const signedIn = {
  authenticated: true,
  isRoot: false,
  organizationId: "org-1",
  rootContainerId: "server-root",
  token: "token",
  userId: "user-1",
  wsTicket: "ws-ticket",
} as const;
const deviceKey = {
  fingerprint: "d".repeat(64),
  privateKey: new Uint8Array([1, 2, 3]),
};

/** A session whose API records the key each sign-in was attempted with. */
async function harness(options: {
  /** Fingerprints the server answers as unknown. */
  unknown?: readonly string[];
  /** Fingerprints whose sign-in fails because the server is unreachable. */
  unreachable?: readonly string[];
  deviceKey?: typeof deviceKey | null | "throws";
  enrollDevice?: DeviceEnroller;
}) {
  const attempts: { fingerprint: string; privateKey: Uint8Array }[] = [];
  const errors: unknown[] = [];
  let challengeStatus: number | null = null;
  const sign = async (fingerprint: string, privateKey: Uint8Array) => {
    attempts.push({ fingerprint, privateKey });
    challengeStatus = options.unknown?.includes(fingerprint)
      ? 404
      : options.unreachable?.includes(fingerprint)
        ? 503
        : null;
    // A fresh response each time, as the real client returns.
    return challengeStatus === null ? { ...signedIn } : null;
  };
  const api = createApi({
    authenticate: sign,
    authenticateWithChallenge: sign,
  });
  // The failure the client records for the last challenge request.
  api.getRequestFailure = () =>
    challengeStatus === null
      ? null
      : createMockRequestFailure({
          message: "refused",
          status: challengeStatus,
        });
  const created = createSessionHarness({
    api,
    enrollDevice: options.enrollDevice,
    deviceSignInKey: async () => {
      if (options.deviceKey === "throws") throw new Error("database busy");
      return options.deviceKey ?? null;
    },
    logger: {
      log: () => undefined,
      logError: (message) => errors.push(message),
    },
  });
  await setGeneratedIdentity(created.identity);
  return { ...created, attempts, errors };
}

test("an enrolled install signs in with its device key", async () => {
  const { attempts, session } = await harness({ deviceKey });
  await expect(session.login()).resolves.toBe(true);
  expect(attempts).toEqual([deviceKey]);
  expect(session.isAuthenticated).toBe(true);
});

test("an install that is not enrolled signs in with the root key", async () => {
  const { attempts, identity, session } = await harness({ deviceKey: null });
  await expect(session.login()).resolves.toBe(true);
  expect(attempts).toEqual([
    {
      fingerprint: identity.signingFingerprint ?? "",
      privateKey:
        identity.signingKeyPair?.signingPrivateKey ?? new Uint8Array(),
    },
  ]);
});

test("a device key the server no longer knows falls back to the root key", async () => {
  const { attempts, identity, session } = await harness({
    deviceKey,
    unknown: [deviceKey.fingerprint],
  });
  await expect(session.login()).resolves.toBe(true);
  expect(attempts.map((attempt) => attempt.fingerprint)).toEqual([
    deviceKey.fingerprint,
    identity.signingFingerprint ?? "",
  ]);
});

test("a registration challenge is answered with the root key", async () => {
  const { attempts, identity, session } = await harness({ deviceKey });
  await expect(session.login("a".repeat(64))).resolves.toBe(true);
  expect(attempts.map((attempt) => attempt.fingerprint)).toEqual([
    identity.signingFingerprint ?? "",
  ]);
});

test("a failed device key lookup is logged and the root key signs in", async () => {
  const { attempts, errors, identity, session } = await harness({
    deviceKey: "throws",
  });
  await expect(session.login()).resolves.toBe(true);
  expect(errors).toEqual(["Device sign-in key unavailable"]);
  expect(attempts.map((attempt) => attempt.fingerprint)).toEqual([
    identity.signingFingerprint ?? "",
  ]);
});

test("an unreachable server does not fall back to the root key", async () => {
  const { attempts, session } = await harness({
    deviceKey,
    unreachable: [deviceKey.fingerprint],
  });
  await expect(session.login()).resolves.toBe(false);
  expect(attempts.map((attempt) => attempt.fingerprint)).toEqual([
    deviceKey.fingerprint,
  ]);
  expect(session.isAuthenticated).toBe(false);
});

test("a renewal whose device key was refused enrolls again", async () => {
  const enrolled: string[] = [];
  const refused = await harness({
    deviceKey,
    unknown: [deviceKey.fingerprint],
    enrollDevice: async ({ userId }) => {
      enrolled.push(userId);
    },
  });
  await refused.session.login();
  expect(enrolled).toEqual(["user-1"]);
  // The device key is refused again at renewal, so enrollment runs again
  // and can find the removal; an accepted key leaves a renewal alone.
  await expect(refused.session.renewExpired()).resolves.toBe(true);
  expect(enrolled).toEqual(["user-1", "user-1"]);

  const accepted = await harness({
    deviceKey,
    enrollDevice: async ({ userId }) => {
      enrolled.push(userId);
    },
  });
  await accepted.session.login();
  await accepted.session.renewExpired();
  expect(enrolled).toEqual(["user-1", "user-1", "user-1"]);
});
