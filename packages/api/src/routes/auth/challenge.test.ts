import { afterAll, expect, test } from "bun:test";
import invariant from "invariant";
import { requestChallenge } from "../../../test/helpers/api";
import { registerFreshKeys } from "../../../test/helpers/auth/registrationFixtures";
import { del } from "../../adapters/keyValueStore";
import { routeApp } from "../../routeApp";

let fingerprint: string | undefined;

afterAll(async () => {
  if (fingerprint) {
    await del(fingerprint);
    await del(`challenge:${fingerprint}`);
  }
});

test("returns a challenge for a known fingerprint", async () => {
  ({ fingerprint } = await registerFreshKeys());

  const res = await requestChallenge(fingerprint);
  expect(res.status).toBe(200);

  const { challenge } = await res.json();
  invariant(typeof challenge === "string", "expected challenge string");
  expect(challenge.length).toBe(64);
});

// Installed clients take exactly this answer to a device key as "this device is no
// longer registered". Another text would leave them signed out without a reason.
test("returns 404 for an unknown fingerprint", async () => {
  const res = await requestChallenge("0".repeat(64));
  expect(res.status).toBe(404);
  expect(await res.json()).toEqual({ error: "Unknown fingerprint" });
});

test("rejects malformed challenge requests through the shared schema", async () => {
  const res = await routeApp.request("/auth/challenge", {
    body: JSON.stringify({ fingerprint: "not-a-fingerprint" }),
    headers: { "Content-Type": "application/json" },
    method: "POST",
  });

  expect(res.status).toBe(400);
  expect(await res.json()).toEqual({ error: "Invalid request" });
});
