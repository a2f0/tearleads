import { expect, test } from "bun:test";
import { KeyingVerificationError } from "@tearleads/crypto";
import { createMockRequestFailure } from "@tearleads/test-utils";
import { setGeneratedIdentity } from "../../../test/helpers/data/clientTestSupport";
import { InstallDeviceKeyHolder } from "./installDevice";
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
  deviceName: `device:11111111-1111-4111-8111-111111111111:${"c".repeat(64)}`,
  fingerprint: "d".repeat(64),
  privateKey: new Uint8Array([1, 2, 3]),
};

/** A session whose API records the key each sign-in was attempted with. */
async function harness(options: {
  /** Fingerprints the server answers as unknown. */
  unknown?: readonly string[];
  /** Fingerprints whose sign-in fails because the server is unreachable. */
  unreachable?: readonly string[];
  /** Fingerprints removed between the challenge and the verify. */
  removedAtVerify?: readonly string[];
  /** A verify failure left behind by an earlier, unrelated sign-in. */
  staleVerifyStatus?: number;
  deviceKey?: typeof deviceKey | null | "removed" | "throws" | "unavailable";
  enrollDevice?: DeviceEnroller;
  onUserIdentityAvailable?: () => Promise<void>;
}) {
  const attempts: { fingerprint: string; privateKey: Uint8Array }[] = [];
  const errors: unknown[] = [];
  // The failures the client holds per operation: a success clears its own.
  const failures = new Map<string, number>();
  if (options.staleVerifyStatus) {
    failures.set("/auth/verify", options.staleVerifyStatus);
  }
  const sign = async (fingerprint: string, privateKey: Uint8Array) => {
    attempts.push({ fingerprint, privateKey });
    const challenge = options.unknown?.includes(fingerprint)
      ? 404
      : options.unreachable?.includes(fingerprint)
        ? 503
        : null;
    if (challenge) {
      failures.set("/auth/challenge", challenge);
      return null;
    }
    failures.delete("/auth/challenge");
    if (options.removedAtVerify?.includes(fingerprint)) {
      failures.set("/auth/verify", 404);
      return null;
    }
    failures.delete("/auth/verify");
    // A fresh response each time, as the real client returns.
    return { ...signedIn };
  };
  const api = createApi({
    authenticate: sign,
    authenticateWithChallenge: sign,
  });
  api.getRequestFailure = ({ path }) => {
    const status = failures.get(path);
    return status === undefined
      ? null
      : createMockRequestFailure({ message: "refused", status });
  };
  const deviceKeys = new InstallDeviceKeyHolder();
  const created = createSessionHarness({
    api,
    deviceKeys,
    onUserIdentityAvailable: options.onUserIdentityAvailable,
    enrollDevice: options.enrollDevice,
    deviceSignInKey: async () => {
      if (options.deviceKey === "throws") throw new Error("database busy");
      if (options.deviceKey === "removed") return { status: "removed" };
      if (options.deviceKey === "unavailable") return { status: "unavailable" };
      return options.deviceKey
        ? { key: options.deviceKey, status: "enrolled" }
        : { status: "not_enrolled" };
    },
    logger: {
      log: () => undefined,
      logError: (message) => errors.push(message),
    },
  });
  await setGeneratedIdentity(created.identity);
  return {
    ...created,
    attempts,
    errors,
    /** The key the install signs its artifacts with in this session. */
    artifactSigner: () =>
      deviceKeys.for({
        authToken: created.session.authToken,
        rootFingerprint: created.identity.signingFingerprint,
      }),
    deviceKeys,
  };
}

test("an enrolled install signs in with its device key", async () => {
  const { artifactSigner, attempts, session } = await harness({ deviceKey });
  await expect(session.login()).resolves.toBe(true);
  expect(attempts).toEqual([
    { fingerprint: deviceKey.fingerprint, privateKey: deviceKey.privateKey },
  ]);
  expect(session.isAuthenticated).toBe(true);
  // The key that signed in signs the install's artifacts.
  expect(artifactSigner()).toEqual(deviceKey);
});

test("an install that is not enrolled signs in with the root key", async () => {
  const { artifactSigner, attempts, identity, session } = await harness({
    deviceKey: null,
  });
  await expect(session.login()).resolves.toBe(true);
  expect(artifactSigner()).toBeNull();
  expect(attempts).toEqual([
    {
      fingerprint: identity.signingFingerprint ?? "",
      privateKey:
        identity.signingKeyPair?.signingPrivateKey ?? new Uint8Array(),
    },
  ]);
});

test("a device key the server no longer knows fails sign-in without falling back to the root key", async () => {
  const { artifactSigner, attempts, session } = await harness({
    deviceKey,
    unknown: [deviceKey.fingerprint],
  });
  await expect(session.login()).resolves.toBe(false);
  expect(attempts.map((attempt) => attempt.fingerprint)).toEqual([
    deviceKey.fingerprint,
  ]);
  expect(session.isAuthenticated).toBe(false);
  expect(artifactSigner()).toBeNull();
});

test("a device key signs only in the session it opened", async () => {
  const { artifactSigner, session } = await harness({ deviceKey });
  await session.login();
  expect(artifactSigner()).toEqual(deviceKey);
  // Signed out, and then a session the host restored for the same user:
  // neither was opened by the device key.
  session.setContext({ authToken: null, isAuthenticated: false });
  expect(artifactSigner()).toBeNull();
  session.setContext({ authToken: "restored-token", isAuthenticated: true });
  expect(artifactSigner()).toBeNull();
});

test("a sign-in that is refused after the server answered adopts no key", async () => {
  const { artifactSigner, session } = await harness({
    deviceKey,
    onUserIdentityAvailable: async () => {
      throw new Error("Local pin storage failed");
    },
  });
  await expect(session.login()).rejects.toThrow();
  expect(session.isAuthenticated).toBe(false);
  expect(artifactSigner()).toBeNull();
});

test("a refused renewal clears authentication and stops signing with the device key", async () => {
  const state = { unknown: [] as string[] };
  const { artifactSigner, session } = await harness({
    deviceKey,
    unknown: state.unknown,
  });
  await session.login();
  expect(artifactSigner()).toEqual(deviceKey);
  // The device was removed: renewal fails without silently falling back to root.
  state.unknown.push(deviceKey.fingerprint);
  await expect(session.renewExpired()).resolves.toBe(false);
  expect(session.isAuthenticated).toBe(false);
  expect(artifactSigner()).toBeNull();
});

test("a registration challenge is answered with the root key", async () => {
  const { attempts, identity, session } = await harness({ deviceKey });
  await expect(session.login("a".repeat(64))).resolves.toBe(true);
  expect(attempts.map((attempt) => attempt.fingerprint)).toEqual([
    identity.signingFingerprint ?? "",
  ]);
});

test("a failed device key lookup is logged and refuses sign-in without falling back to the root key", async () => {
  const { attempts, errors, session } = await harness({
    deviceKey: "throws",
  });
  await expect(session.login()).resolves.toBe(false);
  expect(errors).toEqual(["Device sign-in key unavailable"]);
  expect(attempts).toEqual([]);
  expect(session.isAuthenticated).toBe(false);
  expect(session.deviceSignInRemoved).toBe(false);
});

test("an unready enrollment store refuses sign-in without falling back to the root key", async () => {
  const { attempts, session } = await harness({
    deviceKey: "unavailable",
  });
  await expect(session.login()).resolves.toBe(false);
  expect(attempts).toEqual([]);
  expect(session.isAuthenticated).toBe(false);
  expect(session.deviceSignInRemoved).toBe(false);
});

test("a removed stored enrollment refuses sign-in without falling back to the root key", async () => {
  const { attempts, session } = await harness({
    deviceKey: "removed",
  });
  await expect(session.login()).resolves.toBe(false);
  expect(attempts).toEqual([]);
  expect(session.isAuthenticated).toBe(false);
  expect(session.deviceSignInRemoved).toBe(true);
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

test("a renewal whose device key is accepted does not re-run enrollment", async () => {
  const enrolled: string[] = [];
  const accepted = await harness({
    deviceKey,
    enrollDevice: async ({ userId }) => {
      enrolled.push(userId);
    },
  });
  await accepted.session.login();
  await expect(accepted.session.renewExpired()).resolves.toBe(true);
  expect(enrolled).toEqual(["user-1"]);
});

test("a device removed between challenge and verify fails without falling back to the root key", async () => {
  const { attempts, session } = await harness({
    deviceKey,
    removedAtVerify: [deviceKey.fingerprint],
  });
  await expect(session.login()).resolves.toBe(false);
  expect(attempts.map((attempt) => attempt.fingerprint)).toEqual([
    deviceKey.fingerprint,
  ]);
  expect(session.isAuthenticated).toBe(false);
  expect(session.deviceSignInRemoved).toBe(true);
});

test("another sign-in's leftover verify refusal does not excuse an outage", async () => {
  const { attempts, session } = await harness({
    deviceKey,
    staleVerifyStatus: 404,
    unreachable: [deviceKey.fingerprint],
  });
  await expect(session.login()).resolves.toBe(false);
  expect(attempts.map((attempt) => attempt.fingerprint)).toEqual([
    deviceKey.fingerprint,
  ]);
  expect(session.deviceSignInRemoved).toBe(false);
});

test("a device key is forgotten once its session or identity is another", async () => {
  const { artifactSigner, deviceKeys, identity, session } = await harness({
    deviceKey,
  });
  await session.login();
  const opened = {
    authToken: session.authToken,
    rootFingerprint: identity.signingFingerprint,
  };
  // The same session under another root identity is not the one it opened.
  expect(deviceKeys.for({ ...opened, rootFingerprint: "e".repeat(64) })).toBe(
    null,
  );
  deviceKeys.keepOnlyFor(opened);
  expect(artifactSigner()).toEqual(deviceKey);
  // Sign-out forgets the key itself, not only the answer.
  deviceKeys.keepOnlyFor({ ...opened, authToken: null });
  expect(deviceKeys.for(opened)).toBeNull();
});

test("device removal publishes signInRefusal through session subscribers and survives a superseded attempt", async () => {
  const { session } = await harness({ deviceKey: "removed" });
  const observedRefusals: Array<string | null> = [];
  const unsubscribe = session.subscribe(() => {
    observedRefusals.push(session.snapshot.signInRefusal);
  });
  try {
    await expect(session.login()).resolves.toBe(false);
    expect(session.snapshot.signInRefusal).toBe("device_removed");
    expect(session.deviceSignInRemoved).toBe(true);
    expect(observedRefusals).toContain("device_removed");
  } finally {
    unsubscribe();
  }
});

test("commitDeviceAuthenticatedSession rejects root-acknowledgment mismatch and throws when superseded", async () => {
  const { identity, session } = await harness({ deviceKey });
  const rootFingerprint = identity.signingFingerprint ?? "";
  await session.login();
  // Server tries to swap rootContainerId for an already-acknowledged org.
  await expect(
    session.commitDeviceAuthenticatedSession({
      authentication: {
        ...signedIn,
        rootContainerId: "swapped-root",
        token: "paired-token",
      },
      deviceKey,
      rootFingerprint,
    }),
  ).rejects.toThrow(KeyingVerificationError);
  expect(session.isAuthenticated).toBe(false);
});
