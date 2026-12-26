import { afterAll, expect, test } from "bun:test";
import { submitLogout } from "../../../test/helpers/api";
import { registerFreshKeys } from "../../../test/helpers/auth/registrationFixtures";
import {
  type AuthKeyIdentity,
  authenticateKey,
} from "../../../test/helpers/auth/sessionAuthFixtures";
import { del } from "../../adapters/keyValueStore";

let registered: AuthKeyIdentity;

afterAll(async () => {
  if (registered) {
    await del(registered.fingerprint);
  }
});

test("setup: register user", async () => {
  registered = await registerFreshKeys();
});

test("returns 401 without a token", async () => {
  const res = await submitLogout("");
  expect(res.status).toBe(401);
});

test("destroys session on logout", async () => {
  const token = await authenticateKey(registered);

  const res = await submitLogout(token);
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ message: "ok" });
});

test("returns 401 when using a destroyed session", async () => {
  const token = await authenticateKey(registered);

  const first = await submitLogout(token);
  expect(first.status).toBe(200);

  const second = await submitLogout(token);
  expect(second.status).toBe(401);
});
