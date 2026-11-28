import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { createTestUser } from "@tearleads/test-utils";
import { TWO_FACTOR_ERROR_CODES } from "@tearleads/validators/response";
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
import { getDefaultApiServiceRuntime } from "../runtime";
import {
  beginTwoFactorSetup,
  enableTwoFactor,
  type TwoFactorSessionStore,
} from "./twoFactor";

function createTestSessions(): TwoFactorSessionStore {
  return {
    destroyUserSession: async () => true,
    listUserSessions: async () => [],
    updateSessionTwoFactorStanding: async () => true,
  };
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

test("enableTwoFactor refuses an interleaved secret replacement without incrementing failure count", async () => {
  const user = createTestUser();
  await registerAndAuthenticateWithOrganization(user);
  const runtime = getDefaultApiServiceRuntime();
  const caller = {
    fingerprint: user.fingerprint,
    requiredOrganizationIds: [] as const,
    sessionId: "sess-1",
    sessionToken: user.token,
    sessionVerified: false,
    userId: user.userId,
  };

  await beginTwoFactorSetup(runtime, caller);
  const firstRecord = await loadTwoFactorRecord(db, user.userId);
  if (!firstRecord) throw new Error("expected first pending record");
  const codeForFirst = await currentTotpCodeForRecord(firstRecord);

  // Replace the pending secret between initial load and confirmation by
  // intercepting the transaction call that confirms enrollment.
  let swapped = false;
  const racingDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return async (
          fn: Parameters<typeof db.transaction>[0],
          ...rest: unknown[]
        ) => {
          if (!swapped) {
            swapped = true;
            await beginTwoFactorSetup(runtime, caller);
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

  await expect(
    enableTwoFactor(
      { ...runtime, db: racingDb },
      createTestSessions(),
      caller,
      {
        code: codeForFirst,
        rememberDevice: false,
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
  const user = createTestUser();
  await registerAndAuthenticateWithOrganization(user);
  const runtime = getDefaultApiServiceRuntime();
  const caller = {
    fingerprint: user.fingerprint,
    requiredOrganizationIds: [] as const,
    sessionId: "sess-1",
    sessionToken: user.token,
    sessionVerified: false,
    userId: user.userId,
  };

  await beginTwoFactorSetup(runtime, caller);
  const pending = await loadTwoFactorRecord(db, user.userId);
  if (!pending) throw new Error("expected pending record");
  const validCode = await currentTotpCodeForRecord(pending);

  let raced = false;
  const racingDb = new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return async (
          fn: Parameters<typeof db.transaction>[0],
          ...rest: unknown[]
        ) => {
          if (!raced) {
            raced = true;
            await enableTwoFactor(runtime, createTestSessions(), caller, {
              code: validCode,
              rememberDevice: false,
            });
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

  await expect(
    enableTwoFactor(
      { ...runtime, db: racingDb },
      createTestSessions(),
      caller,
      {
        code: validCode,
        rememberDevice: false,
      },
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
  const user = createTestUser();
  await registerAndAuthenticateWithOrganization(user);
  const runtime = getDefaultApiServiceRuntime();
  const caller = {
    fingerprint: user.fingerprint,
    requiredOrganizationIds: [] as const,
    sessionId: "sess-1",
    sessionToken: user.token,
    sessionVerified: false,
    userId: user.userId,
  };

  await beginTwoFactorSetup(runtime, caller);
  const pending = await loadTwoFactorRecord(db, user.userId);
  if (!pending) throw new Error("expected pending record");
  await enableTwoFactor(runtime, createTestSessions(), caller, {
    code: await currentTotpCodeForRecord(pending),
    rememberDevice: false,
  });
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
