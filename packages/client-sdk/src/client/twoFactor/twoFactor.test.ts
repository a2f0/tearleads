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

function fakeApi(status: () => Promise<RequestResult<TwoFactorStatus>>) {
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
    getTwoFactorStatusResult: status,
    regenerateTwoFactorRecoveryCodesResult: async () =>
      ok({ recoveryCodes: ["c"] }),
    requestAuthChallengeResult: async () => ok({ challenge: CHALLENGE_HEX }),
  } as unknown as Parameters<typeof createTwoFactor>[0];
}

test("status and changes publish the session's standing and sign root-key proofs", async () => {
  const session = fakeSession("token-1");
  const identity = await rootIdentity();
  const api = fakeApi(async () => ok(UNVERIFIED));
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
    return origEnable(body);
  };
  const twoFactor = createTwoFactor(api, session, {
    identity,
    onSessionVerified: () => {},
  });
  let notified = 0;
  twoFactor.subscribe(() => {
    notified += 1;
  });
  expect(twoFactor.snapshot).toBeNull();

  await twoFactor.status();
  expect(twoFactor.snapshot).toEqual(UNVERIFIED);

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

  expect(await twoFactor.enable("123456", { rememberDevice: true })).toEqual([
    "a",
    "b",
  ]);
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
  expect(twoFactor.snapshot).toEqual({
    enabled: true,
    recoveryCodesRemaining: 2,
    requiredByOrganizationIds: [],
    sessionVerified: true,
  });
  expect(session.contexts).toEqual([{ twoFactorDeviceToken: "device-1" }]);

  await twoFactor.regenerateRecoveryCodes({ code: "1", method: "totp" });
  expect(twoFactor.snapshot?.recoveryCodesRemaining).toBe(1);
  expect(notified).toBe(3);
});

test("a seedless install fails fast before calling setup or enable endpoints", async () => {
  const session = fakeSession("token-1");
  let setupCalls = 0;
  let enableCalls = 0;
  const api = fakeApi(async () => ok(UNVERIFIED));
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
  const api = fakeApi(async () => ok(UNVERIFIED));
  let challengeCalls = 0;
  let setupAttempts = 0;
  api.requestAuthChallengeResult = async () => {
    challengeCalls += 1;
    return ok({
      challenge: (challengeCalls === 1 ? "a" : "d").repeat(64),
    });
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

test("pending setup survives a wrong code and token renewal, but clears on new sign-in", async () => {
  const session = fakeSession("token-1");
  const identity = await rootIdentity();
  const api = fakeApi(async () => ok(UNVERIFIED));
  const origEnable = api.enableTwoFactorResult;
  let failedOnce = false;
  api.enableTwoFactorResult = async (body) => {
    if (!failedOnce) {
      failedOnce = true;
      return fail(400, TWO_FACTOR_ERROR_CODES.invalidCode);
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
  expect(await twoFactor.enable("123456")).toEqual(["a", "b"]);

  await twoFactor.beginSetup();
  session.signIn("token-2");
  await expect(twoFactor.enable("123456")).rejects.toMatchObject({
    code: TWO_FACTOR_ERROR_CODES.setupMissing,
    status: 409,
  });
});

test("a new session token forgets the standing", async () => {
  const session = fakeSession("token-1");
  const twoFactor = createTwoFactor(
    fakeApi(async () => ok(UNVERIFIED)),
    session,
    { identity: await rootIdentity(), onSessionVerified: () => {} },
  );
  await twoFactor.status();

  session.signIn("token-2");
  expect(twoFactor.snapshot).toBeNull();
});

test("coalesces concurrent status reads per session token", async () => {
  const session = fakeSession("token-1");
  let calls = 0;
  let answer: (result: RequestResult<TwoFactorStatus>) => void = () => {};
  const twoFactor = createTwoFactor(
    fakeApi(
      () =>
        new Promise((resolve) => {
          calls += 1;
          answer = resolve;
        }),
    ),
    session,
    { identity: await rootIdentity(), onSessionVerified: () => {} },
  );

  const first = twoFactor.status();
  const second = twoFactor.status();
  expect(calls).toBe(1);
  answer(ok(UNVERIFIED));
  expect(await Promise.all([first, second])).toEqual([UNVERIFIED, UNVERIFIED]);

  // A subsequent call after settlement issues a fresh read.
  const third = twoFactor.status();
  expect(calls).toBe(2);
  session.signIn("token-2");
  // A call under a new token never joins the old token's in-flight request.
  const fourth = twoFactor.status();
  expect(calls).toBe(3);
  answer(ok(UNVERIFIED));
  await fourth;
  void third.catch(() => undefined);
});

test("a mutation during an in-flight status read detaches coalescing and preserves post-mutation snapshot", async () => {
  const session = fakeSession("token-1");
  let calls = 0;
  const answers: Array<(result: RequestResult<TwoFactorStatus>) => void> = [];
  const hookStatuses: Promise<TwoFactorStatus>[] = [];
  const twoFactor = createTwoFactor(
    fakeApi(
      () =>
        new Promise((resolve) => {
          calls += 1;
          answers.push(resolve);
        }),
    ),
    session,
    {
      identity: await rootIdentity(),
      onSessionVerified: () => {
        hookStatuses.push(twoFactor.status());
      },
    },
  );

  await twoFactor.beginSetup();
  // Start a pre-mutation status read that remains in flight.
  const preMutationStatus = twoFactor.status();
  expect(calls).toBe(1);

  // Enable 2FA under the same session token while preMutationStatus is in flight.
  await twoFactor.enable("123456");
  expect(twoFactor.snapshot?.enabled).toBe(true);
  // Listener inside onSessionVerified must NOT coalesce onto preMutationStatus.
  expect(calls).toBe(2);

  // Resolve the stale pre-mutation status read with UNVERIFIED; it must NOT
  // overwrite the post-mutation snapshot!
  answers[0]?.(ok(UNVERIFIED));
  expect(await preMutationStatus).toEqual(UNVERIFIED);
  expect(twoFactor.snapshot?.enabled).toBe(true);

  const verifiedStatus: TwoFactorStatus = {
    enabled: true,
    recoveryCodesRemaining: 2,
    requiredByOrganizationIds: [],
    sessionVerified: true,
  };
  answers[1]?.(ok(verifiedStatus));
  const [statusFromVerifiedHook] = hookStatuses;
  if (!statusFromVerifiedHook) throw new Error("Expected hook status promise");
  expect(await statusFromVerifiedHook).toEqual(verifiedStatus);
  expect(twoFactor.snapshot).toEqual(verifiedStatus);
});

test("an answer for an earlier session token is not published", async () => {
  const session = fakeSession("token-1");
  let answer: (result: RequestResult<TwoFactorStatus>) => void = () => {};
  const twoFactor = createTwoFactor(
    fakeApi(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    ),
    session,
    { identity: await rootIdentity(), onSessionVerified: () => {} },
  );

  const pending = twoFactor.status();
  session.signIn("token-2");
  answer(ok(UNVERIFIED));
  expect(await pending).toEqual(UNVERIFIED);
  expect(twoFactor.snapshot).toBeNull();
});

test("enabling reports the verified session, not one that replaced it", async () => {
  const session = fakeSession("token-1");
  let verified = 0;
  const api = fakeApi(async () => ok(UNVERIFIED));
  const twoFactor = createTwoFactor(api, session, {
    identity: await rootIdentity(),
    onSessionVerified: () => {
      verified += 1;
    },
  });

  await twoFactor.beginSetup();
  await twoFactor.enable("123456");
  expect(verified).toBe(1);

  await twoFactor.beginSetup();
  const enable = api.enableTwoFactorResult;
  api.enableTwoFactorResult = async (body) => {
    session.signIn("token-2");
    return enable(body);
  };
  await twoFactor.enable("123456");
  expect(verified).toBe(1);
});

test("in-flight enable and disable protect another identity's device token while allowing same-sign-in renewal", async () => {
  const session = fakeSession("token-1");
  const api = fakeApi(async () => ok(UNVERIFIED));
  const twoFactor = createTwoFactor(api, session, {
    identity: await rootIdentity(),
    onSessionVerified: () => {},
  });

  // Same-sign-in token renewal preserves device-token updates.
  await twoFactor.beginSetup();
  const enable = api.enableTwoFactorResult;
  api.enableTwoFactorResult = async (body) => {
    session.renew("token-1-refreshed");
    return enable(body);
  };
  await twoFactor.enable("123456", { rememberDevice: true });
  expect(session.contexts).toEqual([{ twoFactorDeviceToken: "device-1" }]);

  const disable = api.disableTwoFactorResult;
  api.disableTwoFactorResult = async (body) => {
    session.renew("token-1-renewed");
    return disable(body);
  };
  await twoFactor.disable({ code: "123456", method: "totp" });
  expect(session.contexts).toEqual([
    { twoFactorDeviceToken: "device-1" },
    { twoFactorDeviceToken: null },
  ]);

  // Switching to another sign-in never overwrites or clears its device token.
  session.contexts.length = 0;
  await twoFactor.beginSetup();
  api.enableTwoFactorResult = async (body) => {
    session.signIn("token-2");
    return enable(body);
  };
  await twoFactor.enable("123456", { rememberDevice: true });
  expect(session.contexts).toEqual([]);

  api.disableTwoFactorResult = async (body) => {
    session.signIn("token-3");
    return disable(body);
  };
  await twoFactor.disable({ code: "123456", method: "totp" });
  expect(session.contexts).toEqual([]);
});
