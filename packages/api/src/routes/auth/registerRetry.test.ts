import { afterAll, expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { containers, organizations, users } from "@tearleads/api-shared/schema";
import { toFingerprint } from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import type { RegistrationRequest } from "@tearleads/validators/request";
import { eq } from "drizzle-orm";
import { createRegistrationRequestBody } from "../../../test/helpers/api";
import {
  buildRegistrationRequest,
  postRegistration,
} from "../../../test/helpers/auth/registrationFixtures";
import { del } from "../../adapters/keyValueStore";

const fingerprints = new Set<string>();

afterAll(async () => {
  for (const fingerprint of fingerprints) {
    await del(fingerprint);
    await del(`challenge:${fingerprint}`);
  }
});

async function register(body: RegistrationRequest) {
  fingerprints.add(await toFingerprint(base64ToBytes(body.signingPublicKey)));
  return postRegistration(body);
}

async function expectNoPartialRegistration(
  rejected: RegistrationRequest,
  first: RegistrationRequest,
): Promise<void> {
  expect(
    await db.select().from(users).where(eq(users.id, rejected.userId)),
  ).toHaveLength(0);
  expect(
    await db
      .select()
      .from(organizations)
      .where(eq(organizations.id, rejected.organizationId)),
  ).toHaveLength(0);
  const [root] = await db
    .select()
    .from(containers)
    .where(eq(containers.id, first.rootContainerId));
  expect(root?.organizationId).toBe(first.organizationId);
}

test("registration retries reject the existing key before reusing its root", async () => {
  const firstBuilt = await buildRegistrationRequest();
  expect((await register(firstBuilt.body)).status).toBe(200);

  const retry = await createRegistrationRequestBody(
    firstBuilt.signingPublicKey,
    firstBuilt.signingPrivateKey,
    firstBuilt.publicKey,
    { rootContainerId: firstBuilt.body.rootContainerId },
  );
  for (const request of [firstBuilt.body, retry]) {
    const response = await register(request);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "Key already exists, try logging in",
    });
  }
  await expectNoPartialRegistration(retry, firstBuilt.body);
});

test("another key cannot reuse a registered root or leave a partial organization", async () => {
  const { body: first } = await buildRegistrationRequest();
  expect((await register(first)).status).toBe(200);
  const { body: other } = await buildRegistrationRequest({
    rootContainerId: first.rootContainerId,
  });
  const response = await register(other);
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: "Root container ID is unavailable",
  });
  await expectNoPartialRegistration(other, first);
});
