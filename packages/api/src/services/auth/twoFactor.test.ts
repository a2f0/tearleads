import { expect, spyOn, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { TWO_FACTOR_ERROR_CODES } from "@tearleads/validators/response";
import {
  signedTwoFactorEnableSignature,
  signedTwoFactorSetupBody,
} from "../../../test/helpers/auth/twoFactor";
import { registerAndAuthenticateWithOrganization } from "../../../test/helpers/registerUser";
import { readTwoFactorSecretKey } from "../../utils/serverSecrets";
import { checkSecondFactorCode } from "../../workflows/auth/twoFactor/codeCheck";
import {
  openTwoFactorSecret,
  sealTwoFactorSecret,
} from "../../workflows/auth/twoFactor/secretSeal";
import {
  countRecoveryCodes,
  loadTwoFactorRecord,
  type TwoFactorRecord,
} from "../../workflows/auth/twoFactor/store";
import {
  generateTotpSecret,
  totpCode,
  totpStep,
} from "../../workflows/auth/twoFactor/totp";
import {
  type ApiServiceRuntime,
  getDefaultApiServiceRuntime,
} from "../runtime";
import {
  beginTwoFactorSetup,
  enableTwoFactor,
  type TwoFactorCaller,
  type TwoFactorSessionStore,
} from "./twoFactor";

function createTestSessions(): TwoFactorSessionStore {
  return {
    destroyUserSession: async () => true,
    listUserSessions: async () => [],
    updateSessionTwoFactorStanding: async () => true,
  };
}

function callerFor(user: TestUser): TwoFactorCaller {
  return {
    apiOrigin: "http://localhost",
    fingerprint: user.fingerprint,
    requiredOrganizationIds: [],
    sessionId: "sess-1",
    sessionToken: user.token,
    sessionVerified: false,
    userId: user.userId,
  };
}

function racingTransaction(before: () => Promise<void>) {
  let raced = false;
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return async (
          fn: Parameters<typeof db.transaction>[0],
          ...rest: unknown[]
        ) => {
          if (!raced) {
            raced = true;
            await before();
          }
          return (
            target.transaction as (
              callback: typeof fn,
              ...args: unknown[]
            ) => Promise<unknown>
          )(fn, ...rest);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
}

async function currentTotpCodeForRecord(
  record: TwoFactorRecord,
  nowMs = Date.now(),
): Promise<string> {
  const secret = await openTwoFactorSecret({
    sealed: record.secretCiphertext,
    serverSecret: readTwoFactorSecretKey(),
    userId: record.userId,
  });
  return totpCode(secret, totpStep(nowMs));
}

/** A user with a pending secret, and the request that turns two-factor on. */
async function pendingEnrollment() {
  const user = createTestUser();
  await registerAndAuthenticateWithOrganization(user);
  const runtime = getDefaultApiServiceRuntime();
  const caller = callerFor(user);
  const setup = await beginTwoFactorSetup(
    runtime,
    caller,
    await signedTwoFactorSetupBody(user),
  );
  const pending = await loadTwoFactorRecord(db, user.userId);
  if (!pending) throw new Error("expected pending record");
  const request = {
    code: await currentTotpCodeForRecord(pending),
    rememberDevice: false,
    rootSignature: signedTwoFactorEnableSignature(user, setup.setupChallenge),
    setupChallenge: setup.setupChallenge,
  };
  return { caller, request, runtime, user };
}

test("enableTwoFactor refuses an interleaved secret replacement without incrementing failure count", async () => {
  const user = createTestUser();
  await registerAndAuthenticateWithOrganization(user);
  const runtime = getDefaultApiServiceRuntime();
  const caller = callerFor(user);

  const firstSetup = await beginTwoFactorSetup(
    runtime,
    caller,
    await signedTwoFactorSetupBody(user),
  );
  const firstRecord = await loadTwoFactorRecord(db, user.userId);
  if (!firstRecord) throw new Error("expected first pending record");
  const codeForFirst = await currentTotpCodeForRecord(firstRecord);
  const firstRootSignature = signedTwoFactorEnableSignature(
    user,
    firstSetup.setupChallenge,
  );

  const racingDb = racingTransaction(async () => {
    await beginTwoFactorSetup(
      runtime,
      caller,
      await signedTwoFactorSetupBody(user),
    );
  });

  await expect(
    enableTwoFactor(
      { ...runtime, db: racingDb },
      createTestSessions(),
      caller,
      {
        code: codeForFirst,
        rememberDevice: false,
        rootSignature: firstRootSignature,
        setupChallenge: firstSetup.setupChallenge,
      },
    ),
  ).rejects.toMatchObject({
    code: TWO_FACTOR_ERROR_CODES.invalidCode,
    status: 400,
  });

  const current = await loadTwoFactorRecord(db, user.userId);
  expect(current?.enabledAt).toBeNull();
  expect(current?.secretCiphertext).not.toBe(firstRecord.secretCiphertext);
  expect(current?.failedAttempts).toBe(0);
  expect(await countRecoveryCodes(db, user.userId)).toBe(0);
});

test("enableTwoFactor returns 409 already_enabled when a concurrent enrollment wins", async () => {
  const { caller, request, runtime, user } = await pendingEnrollment();
  const racingDb = racingTransaction(async () => {
    await enableTwoFactor(runtime, createTestSessions(), caller, request);
  });

  await expect(
    enableTwoFactor(
      { ...runtime, db: racingDb },
      createTestSessions(),
      caller,
      request,
    ),
  ).rejects.toMatchObject({
    code: TWO_FACTOR_ERROR_CODES.alreadyEnabled,
    status: 409,
  });

  const active = await loadTwoFactorRecord(db, user.userId);
  expect(active?.enabledAt).not.toBeNull();
  expect(active?.failedAttempts).toBe(0);
});

test("checkSecondFactorCode against a stale secret record does not penalize a newer enabled secret", async () => {
  const { caller, request, runtime, user } = await pendingEnrollment();
  await enableTwoFactor(runtime, createTestSessions(), caller, request);
  const active = await loadTwoFactorRecord(db, user.userId);
  if (!active) throw new Error("expected active record");

  const staleSecret = generateTotpSecret();
  const staleSealed = await sealTwoFactorSecret({
    secret: staleSecret,
    serverSecret: readTwoFactorSecretKey(),
    userId: user.userId,
  });
  const now = new Date();

  // Neither a code valid for the stale secret nor a wrong code can verify or
  // increment failedAttempts on the active secret.
  for (const code of [
    totpCode(staleSecret, totpStep(now.getTime())),
    "000000",
  ]) {
    const outcome = await checkSecondFactorCode({
      answer: { code, method: "totp" },
      executor: db,
      now,
      record: { ...active, secretCiphertext: staleSealed },
      serverSecret: readTwoFactorSecretKey(),
    });
    expect(outcome).toEqual({ status: "invalid" });
  }

  const after = await loadTwoFactorRecord(db, user.userId);
  expect(after?.failedAttempts).toBe(0);
  expect(after?.lastUsedStep).toBe(active.lastUsedStep);
});

/** Turns two-factor on while one step after it fails, and checks the answer. */
async function enableWithFailure(
  sessions: Partial<TwoFactorSessionStore>,
  rememberIn?: ApiServiceRuntime["keyValueStore"],
) {
  const { caller, request, runtime, user } = await pendingEnrollment();
  const consoleError = spyOn(console, "error").mockImplementation(() => {});
  try {
    const answer = await enableTwoFactor(
      { ...runtime, keyValueStore: rememberIn ?? runtime.keyValueStore },
      { ...createTestSessions(), ...sessions },
      caller,
      { ...request, rememberDevice: rememberIn !== undefined },
    );
    expect(answer).toEqual({
      enabled: true,
      recoveryCodes: expect.any(Array),
    });
    expect(answer.recoveryCodes).toHaveLength(10);
    expect(consoleError).toHaveBeenCalledTimes(1);
  } finally {
    consoleError.mockRestore();
  }
  const active = await loadTwoFactorRecord(db, user.userId);
  expect(active?.enabledAt).not.toBeNull();
}

const openSessions = async () =>
  ["sess-1", "sess-2", "sess-3"].map((id) => ({ id }));

test("a session that cannot be marked as verified does not cost the recovery codes", async () => {
  const ended: string[] = [];
  await enableWithFailure({
    destroyUserSession: async ({ sessionId }) => {
      ended.push(sessionId);
      return true;
    },
    listUserSessions: openSessions,
    updateSessionTwoFactorStanding: async () => {
      throw new Error("session store unavailable");
    },
  });
  expect(ended).toEqual(["sess-2", "sess-3"]);
});

test("a session that cannot be ended costs neither the codes nor the end of the others", async () => {
  const ended: string[] = [];
  await enableWithFailure({
    destroyUserSession: async ({ sessionId }) => {
      if (sessionId === "sess-2") throw new Error("session store unavailable");
      // The answer has to wait for this one, although the other has failed.
      await Bun.sleep(20);
      ended.push(sessionId);
      return true;
    },
    listUserSessions: openSessions,
  });
  expect(ended).toEqual(["sess-3"]);
});

test("a device that cannot be remembered does not cost the recovery codes", async () => {
  const { keyValueStore } = getDefaultApiServiceRuntime();
  await enableWithFailure(
    {},
    {
      ...keyValueStore,
      set: async (key, value, ttlSeconds) => {
        if (key.startsWith("two-factor-device:")) {
          throw new Error("session store unavailable");
        }
        await keyValueStore.set(key, value, ttlSeconds);
      },
    },
  );
});
