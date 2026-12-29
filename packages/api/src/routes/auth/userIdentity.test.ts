import { afterAll, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { userRootIdentityPops } from "@tearleads/api-shared/schema";
import { toFingerprint } from "@tearleads/crypto";
import { isUserIdentityResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { fetchUserIdentity } from "../../../test/helpers/api";
import {
  type GeneratedRegistrationKeys,
  registerFreshKeys,
} from "../../../test/helpers/auth/registrationFixtures";
import { authenticateKey } from "../../../test/helpers/auth/sessionAuthFixtures";
import { del } from "../../adapters/keyValueStore";

let registered: GeneratedRegistrationKeys;
let userId: string;

afterAll(async () => {
  if (registered) {
    await del(registered.fingerprint);
  }
});

test("setup: register user", async () => {
  const result = await registerFreshKeys();
  invariant(typeof result.body.userId === "string", "expected userId string");
  registered = result;
  userId = result.body.userId;
});

test("returns 401 without a token", async () => {
  const res = await fetchUserIdentity(userId, "");
  expect(res.status).toBe(401);
});

test("returns the complete identity for a valid user", async () => {
  const token = await authenticateKey(registered);

  const res = await fetchUserIdentity(userId, token);
  expect(res.status).toBe(200);

  const body = await res.json();
  expect(isUserIdentityResponse(body)).toBe(true);
  expect(body.userId).toBe(userId);
  expect(typeof body.signingPublicKey).toBe("string");
  expect(body.signingKeyFingerprint).toBe(registered.fingerprint);
  expect(typeof body.encapsulationPublicKey).toBe("string");
  expect(body.encapsulationPublicKey.length).toBeGreaterThan(0);
  const expectedEncapsulationFingerprint = await toFingerprint(
    registered.publicKey,
  );
  expect(body.encapsulationKeyFingerprint).toBe(
    expectedEncapsulationFingerprint,
  );
  expect(body.rootIdentityPop).toMatchObject({
    rootRecoveryKeyFingerprint: expectedEncapsulationFingerprint,
    rootSigningKeyFingerprint: registered.fingerprint,
    suite: "ml-dsa87-root-identity-pop-v1",
    userId,
    version: 1,
  });
});

test("returns 404 for a non-existent user", async () => {
  const token = await authenticateKey(registered);

  const res = await fetchUserIdentity(
    "00000000-0000-0000-0000-000000000000",
    token,
  );
  expect(res.status).toBe(404);
  const body = await res.json();
  expect(body.error).toBe("User not found");
});

test("fails closed with 500 if a stored user is missing its required rootIdentityPop", async () => {
  const victim = await registerFreshKeys();
  invariant(typeof victim.body.userId === "string", "expected userId string");
  const token = await authenticateKey(registered);

  await db
    .delete(userRootIdentityPops)
    .where(eq(userRootIdentityPops.userId, victim.body.userId));

  const res = await fetchUserIdentity(victim.body.userId, token);
  expect(res.status).toBe(500);
});
