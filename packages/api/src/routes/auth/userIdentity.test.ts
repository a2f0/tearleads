import { afterAll, expect, test } from "bun:test";
import { toFingerprint } from "@tearleads/crypto";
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
  expect(body.userId).toBe(userId);
  expect(typeof body.signingPublicKey).toBe("string");
  expect(body.signingKeyFingerprint).toBe(registered.fingerprint);
  expect(typeof body.encapsulationPublicKey).toBe("string");
  expect(body.encapsulationPublicKey.length).toBeGreaterThan(0);
  expect(body.encapsulationKeyFingerprint).toBe(
    await toFingerprint(registered.publicKey),
  );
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
