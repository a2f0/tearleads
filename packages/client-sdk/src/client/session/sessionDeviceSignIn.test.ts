import { expect, test } from "bun:test";
import { setGeneratedIdentity } from "../../../test/helpers/data/clientTestSupport";
import { createApi, createSessionHarness } from "./session.testFixtures";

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
  deviceKey?: typeof deviceKey | null | "throws";
}) {
  const attempts: { fingerprint: string; privateKey: Uint8Array }[] = [];
  const errors: unknown[] = [];
  const sign = async (fingerprint: string, privateKey: Uint8Array) => {
    attempts.push({ fingerprint, privateKey });
    return options.unknown?.includes(fingerprint) ? null : signedIn;
  };
  const created = createSessionHarness({
    api: createApi({
      authenticate: sign,
      authenticateWithChallenge: sign,
    }),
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
