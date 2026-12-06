import { expect, test } from "bun:test";
import type { RequestResult } from "@tearleads/api-client";
import {
  generateSigningKeyPair,
  toFingerprint,
  twoFactorEnableSigningBytes,
  twoFactorSetupSigningBytes,
  verify,
} from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import { TWO_FACTOR_ERROR_CODES } from "@tearleads/validators/response";
import type { SessionContext, SessionSnapshot } from "../session/sessionTypes";
import {
  createTwoFactor,
  TwoFactorRequestError,
  type TwoFactorStatus,
} from "./index";

const API_ORIGIN = "https://api.example.test";
const CHALLENGE_HEX = "a".repeat(64);
const SETUP_CHALLENGE = "b".repeat(64);

const UNVERIFIED: TwoFactorStatus = {
  enabled: false,
  recoveryCodesRemaining: 0,
  requiredByOrganizationIds: ["org-1"],
  sessionVerified: false,
};

function ok<T>(data: T): RequestResult<T> {
  return { data, ok: true } as RequestResult<T>;
}

function fail(status: number, code: string, message = "refused") {
  return {
    code,
    kind: "http",
    message,
    method: "POST",
    ok: false,
    path: "/auth/two-factor",
    report: () => {},
    status,
    statusText: "Error",
  } as RequestResult<never>;
}

async function rootIdentity(seedByte = 7) {
  const signingKeyPair = generateSigningKeyPair(
    new Uint8Array(32).fill(seedByte),
  );
  return {
    signingFingerprint: await toFingerprint(signingKeyPair.signingPublicKey),
    signingKeyPair,
  };
}

function fakeSession(authToken: string) {
  const listeners = new Set<() => void>();
  const contexts: SessionContext[] = [];
  let signInGeneration = 1;
  const session = {
    captureSignIn() {
      const captured = signInGeneration;
      return () => signInGeneration === captured;
    },
    contexts,
    renew(token: string) {
      session.snapshot = { authToken: token } as SessionSnapshot;
      for (const listener of listeners) listener();
    },
    setContext(context: SessionContext) {
      contexts.push(context);
    },
    snapshot: { authToken } as SessionSnapshot,
    signIn(token: string) {
      signInGeneration += 1;
      session.snapshot = { authToken: token } as SessionSnapshot;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return session;
}

function fakeApi() {
  return {
    beginTwoFactorSetupResult: async () =>
      ok({
        otpauthUri: "otpauth://totp/x",
        secret: "SECRET",
        setupChallenge: SETUP_CHALLENGE,
      }),
    disableTwoFactorResult: async () =>
      ok({ ...UNVERIFIED, requiredByOrganizationIds: [] }),
    enableTwoFactorResult: async () =>
      ok({ deviceToken: "device-1", enabled: true, recoveryCodes: ["a", "b"] }),
    getAuthOrigin: () => API_ORIGIN,
    getTwoFactorStatusResult: async () => ok(UNVERIFIED),
    regenerateTwoFactorRecoveryCodesResult: async () =>
      ok({ recoveryCodes: ["c"] }),
    requestAuthChallengeResult: async () => ok({ challenge: CHALLENGE_HEX }),
  } as unknown as Parameters<typeof createTwoFactor>[0];
}

test("beginSetup and enable sign root-key proofs bound to origin and setupChallenge", async () => {
  const session = fakeSession("token-1");
  const identity = await rootIdentity();
  const api = fakeApi();
  let setupSig = "";
  let enableSig = "";
  const origSetup = api.beginTwoFactorSetupResult;
  const origEnable = api.enableTwoFactorResult;
  api.beginTwoFactorSetupResult = async (body, options) => {
    setupSig = body.rootSignature;
    return origSetup(body, options);
  };
  api.enableTwoFactorResult = async (body) => {
    enableSig = body.rootSignature;
    expect(body.setupChallenge).toBe(SETUP_CHALLENGE);
    return origEnable(body);
  };
  const twoFactor = createTwoFactor(api, session, {
    identity,
    onSessionVerified: () => {},
  });

  await twoFactor.beginSetup();
  expect(
    verify(
      base64ToBytes(setupSig),
      twoFactorSetupSigningBytes({
        apiOrigin: API_ORIGIN,
        challengeHex: CHALLENGE_HEX,
        fingerprint: identity.signingFingerprint,
      }),
      identity.signingKeyPair.signingPublicKey,
    ),
  ).toBe(true);

  await twoFactor.enable("123456");
  expect(
    verify(
      base64ToBytes(enableSig),
      twoFactorEnableSigningBytes({
        apiOrigin: API_ORIGIN,
        fingerprint: identity.signingFingerprint,
        setupChallenge: SETUP_CHALLENGE,
      }),
      identity.signingKeyPair.signingPublicKey,
    ),
  ).toBe(true);
});

test("a seedless install fails fast before calling setup or enable endpoints", async () => {
  const session = fakeSession("token-1");
  let setupCalls = 0;
  let enableCalls = 0;
  const api = fakeApi();
  api.beginTwoFactorSetupResult = async () => {
    setupCalls += 1;
    return ok({
      otpauthUri: "otpauth://totp/x",
      secret: "SECRET",
      setupChallenge: SETUP_CHALLENGE,
    });
  };
  api.enableTwoFactorResult = async () => {
    enableCalls += 1;
    return ok({ enabled: true, recoveryCodes: ["a"] });
  };
  const twoFactor = createTwoFactor(api, session, {
    identity: { signingFingerprint: "c".repeat(64), signingKeyPair: null },
    onSessionVerified: () => {},
  });

  const setupError = await twoFactor.beginSetup().catch((e: unknown) => e);
  expect(setupError).toBeInstanceOf(TwoFactorRequestError);
  expect(setupError).toMatchObject({
    code: TWO_FACTOR_ERROR_CODES.rootKeyRequired,
    status: 403,
  });
  const enableError = await twoFactor.enable("123456").catch((e: unknown) => e);
  expect(enableError).toBeInstanceOf(TwoFactorRequestError);
  expect(enableError).toMatchObject({
    code: TWO_FACTOR_ERROR_CODES.rootKeyRequired,
    status: 403,
  });
  expect(setupCalls).toBe(0);
  expect(enableCalls).toBe(0);
});

test("beginSetup retries once with a fresh challenge after silent session renewal", async () => {
  const session = fakeSession("token-1");
  const identity = await rootIdentity();
  const api = fakeApi();
  let challengeCalls = 0;
  let setupAttempts = 0;
  api.requestAuthChallengeResult = async () => {
    challengeCalls += 1;
    return ok({ challenge: (challengeCalls === 1 ? "a" : "d").repeat(64) });
  };
  const origSetup = api.beginTwoFactorSetupResult;
  api.beginTwoFactorSetupResult = async (body, options) => {
    setupAttempts += 1;
    if (setupAttempts === 1) {
      expect(options?.retryOnSessionExpired).toBe("renew-only");
      session.renew("token-1-renewed");
      return fail(401, "session_refresh_required");
    }
    expect(options?.retryOnSessionExpired).toBe(false);
    expect(
      verify(
        base64ToBytes(body.rootSignature),
        twoFactorSetupSigningBytes({
          apiOrigin: API_ORIGIN,
          challengeHex: "d".repeat(64),
          fingerprint: identity.signingFingerprint,
        }),
        identity.signingKeyPair.signingPublicKey,
      ),
    ).toBe(true);
    return origSetup(body, options);
  };
  const twoFactor = createTwoFactor(api, session, {
    identity,
    onSessionVerified: () => {},
  });

  const setup = await twoFactor.beginSetup();
  expect(setup).toEqual({ otpauthUri: "otpauth://totp/x", secret: "SECRET" });
  expect(challengeCalls).toBe(2);
  expect(setupAttempts).toBe(2);
});

test("beginSetup retries once on a transient 403 challenge race and ignores stale overlapping setups", async () => {
  const session = fakeSession("token-1");
  const identity = await rootIdentity();
  const api = fakeApi();
  let setupAttempts = 0;
  api.beginTwoFactorSetupResult = async () => {
    setupAttempts += 1;
    if (setupAttempts === 1) {
      return fail(403, TWO_FACTOR_ERROR_CODES.rootKeyRequired);
    }
    return ok({
      otpauthUri: "otpauth://totp/x",
      secret: "SECRET",
      setupChallenge: SETUP_CHALLENGE,
    });
  };
  const twoFactor = createTwoFactor(api, session, {
    identity,
    onSessionVerified: () => {},
  });

  await twoFactor.beginSetup();
  expect(setupAttempts).toBe(2);

  const firstSetup =
    Promise.withResolvers<
      RequestResult<{
        otpauthUri: string;
        secret: string;
        setupChallenge: string;
      }>
    >();
  const secondChallenge = "e".repeat(64);
  let callIndex = 0;
  api.beginTwoFactorSetupResult = async () => {
    callIndex += 1;
    return callIndex === 1
      ? firstSetup.promise
      : ok({
          otpauthUri: "otpauth://totp/new",
          secret: "NEWSECRET",
          setupChallenge: secondChallenge,
        });
  };
  let enabledChallenge = "";
  const origEnable = api.enableTwoFactorResult;
  api.enableTwoFactorResult = async (body) => {
    enabledChallenge = body.setupChallenge;
    return origEnable(body);
  };

  const firstPromise = twoFactor.beginSetup();
  await twoFactor.beginSetup();
  firstSetup.resolve(
    ok({
      otpauthUri: "otpauth://totp/old",
      secret: "OLDSECRET",
      setupChallenge: "f".repeat(64),
    }),
  );
  await firstPromise;
  await twoFactor.enable("123456");
  expect(enabledChallenge).toBe(secondChallenge);
});

test("pending setup survives a wrong code and token renewal, but clears on rootKeyRequired or new sign-in", async () => {
  const session = fakeSession("token-1");
  const identity = await rootIdentity();
  const api = fakeApi();
  const origEnable = api.enableTwoFactorResult;
  let mode: "invalid" | "ok" | "root_required" = "invalid";
  api.enableTwoFactorResult = async (body) => {
    if (mode === "invalid")
      return fail(400, TWO_FACTOR_ERROR_CODES.invalidCode);
    if (mode === "root_required") {
      return fail(403, TWO_FACTOR_ERROR_CODES.rootKeyRequired);
    }
    return origEnable(body);
  };
  const twoFactor = createTwoFactor(api, session, {
    identity,
    onSessionVerified: () => {},
  });

  await expect(twoFactor.enable("123456")).rejects.toMatchObject({
    code: TWO_FACTOR_ERROR_CODES.setupMissing,
    status: 409,
  });
  await twoFactor.beginSetup();
  await expect(twoFactor.enable("000000")).rejects.toMatchObject({
    code: TWO_FACTOR_ERROR_CODES.invalidCode,
    status: 400,
  });
  session.renew("token-1-renewed");
  mode = "ok";
  expect(await twoFactor.enable("123456")).toEqual(["a", "b"]);

  await twoFactor.beginSetup();
  mode = "root_required";
  await expect(twoFactor.enable("123456")).rejects.toMatchObject({
    code: TWO_FACTOR_ERROR_CODES.rootKeyRequired,
    status: 403,
  });
  // Pending setup was cleared after 403 rootKeyRequired.
  await expect(twoFactor.enable("123456")).rejects.toMatchObject({
    code: TWO_FACTOR_ERROR_CODES.setupMissing,
    status: 409,
  });

  await twoFactor.beginSetup();
  session.signIn("token-2");
  await expect(twoFactor.enable("123456")).rejects.toMatchObject({
    code: TWO_FACTOR_ERROR_CODES.setupMissing,
    status: 409,
  });
});
