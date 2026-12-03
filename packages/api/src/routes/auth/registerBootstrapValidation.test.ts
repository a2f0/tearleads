import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { users } from "@tearleads/api-shared/schema";
import {
  generateKemSeedAndKeyPair,
  generateSigningSeedAndKeyPair,
  generateUserDeviceKeys,
} from "@tearleads/crypto";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { createRegistrationRequestBody } from "../../../test/helpers/api";
import { routeApp } from "../../routeApp";

test("POST /auth/register rejects initial org policies that do not bootstrap the registering user as sole admin", async () => {
  const { signingPrivateKey, signingPublicKey } =
    generateSigningSeedAndKeyPair();
  const { publicKey } = generateKemSeedAndKeyPair();
  const body = await createRegistrationRequestBody(
    signingPublicKey,
    signingPrivateKey,
    publicKey,
  );
  const onlyProjectionMember = body.initialOrganizationPolicy.projection[0];
  invariant(onlyProjectionMember, "expected initial org projection member");

  const response = await routeApp.request("/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...body,
      initialOrganizationPolicy: {
        ...body.initialOrganizationPolicy,
        projection: [
          {
            ...onlyProjectionMember,
            role: "member",
          },
        ],
      },
    }),
  });

  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error:
      "initialOrganizationPolicy projection must contain the registering user as sole admin",
  });
});

test("POST /auth/register rejects malformed initial root container event records", async () => {
  const { signingPrivateKey, signingPublicKey } =
    generateSigningSeedAndKeyPair();
  const { publicKey } = generateKemSeedAndKeyPair();
  const body = await createRegistrationRequestBody(
    signingPublicKey,
    signingPrivateKey,
    publicKey,
  );

  const response = await routeApp.request("/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...body,
      initialRootContainer: {
        ...body.initialRootContainer,
        event: {
          ...body.initialRootContainer.event,
          version: "2",
        },
      },
    }),
  });

  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: "Initial root container event.version is invalid",
  });
});

test("POST /auth/register rejects malformed initial root container KEK records", async () => {
  const { signingPrivateKey, signingPublicKey } =
    generateSigningSeedAndKeyPair();
  const { publicKey } = generateKemSeedAndKeyPair();
  const body = await createRegistrationRequestBody(
    signingPublicKey,
    signingPrivateKey,
    publicKey,
  );

  const response = await routeApp.request("/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...body,
      initialRootContainer: {
        ...body.initialRootContainer,
        keyEpoch: {
          ...body.initialRootContainer.keyEpoch,
          keyEpoch: "1",
        },
      },
    }),
  });

  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: "Initial root container key epoch.keyEpoch is invalid",
  });
});

test("POST /auth/register rejects missing initial root user recipient keys", async () => {
  const { signingPrivateKey, signingPublicKey } =
    generateSigningSeedAndKeyPair();
  const { publicKey } = generateKemSeedAndKeyPair();
  const body = await createRegistrationRequestBody(
    signingPublicKey,
    signingPrivateKey,
    publicKey,
  );
  const initialRootContainer = { ...body.initialRootContainer };
  delete initialRootContainer.userRecipientKeys;

  const response = await routeApp.request("/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...body,
      initialRootContainer,
    }),
  });

  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: "Initial root container user recipient keys is invalid",
  });
});

test("POST /auth/register rejects an invalid initialUserDeviceState without persisting a user", async () => {
  const { signingPrivateKey, signingPublicKey } =
    generateSigningSeedAndKeyPair();
  const { publicKey } = generateKemSeedAndKeyPair();
  const body = await createRegistrationRequestBody(
    signingPublicKey,
    signingPrivateKey,
    publicKey,
  );

  const originalSig = body.initialUserDeviceState.link.state.signature;
  const tamperedSig = `${originalSig[0] === "A" ? "B" : "A"}${originalSig.slice(1)}`;
  const response = await routeApp.request("/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      ...body,
      initialUserDeviceState: {
        ...body.initialUserDeviceState,
        link: {
          ...body.initialUserDeviceState.link,
          state: {
            ...body.initialUserDeviceState.link.state,
            signature: tamperedSig,
          },
        },
      },
    }),
  });

  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({
    error: expect.stringContaining("Invalid initialUserDeviceState"),
  });
  const stored = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, body.userId));
  expect(stored).toEqual([]);
});

test("POST /auth/register rejects a genesis device signing key already claimed by an existing root or device", async () => {
  const firstSigning = generateSigningSeedAndKeyPair();
  const firstKem = generateKemSeedAndKeyPair();
  const firstDevice = generateUserDeviceKeys();
  const firstBody = await createRegistrationRequestBody(
    firstSigning.signingPublicKey,
    firstSigning.signingPrivateKey,
    firstKem.publicKey,
    { device: firstDevice },
  );
  const firstResponse = await routeApp.request("/auth/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(firstBody),
  });
  expect(firstResponse.status).toBe(200);

  for (const mode of ["existingRoot", "existingDevice"] as const) {
    const secondSigning = generateSigningSeedAndKeyPair();
    const secondKem = generateKemSeedAndKeyPair();
    const collidingSigningKeyPair =
      mode === "existingRoot" ? firstSigning : firstDevice.signingKeyPair;
    const secondBody = await createRegistrationRequestBody(
      secondSigning.signingPublicKey,
      secondSigning.signingPrivateKey,
      secondKem.publicKey,
      {
        device: {
          ...generateUserDeviceKeys(),
          signingKeyPair: collidingSigningKeyPair,
        },
      },
    );
    const response = await routeApp.request("/auth/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(secondBody),
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error:
        "A device signing key in initialUserDeviceState is already registered",
    });
    const stored = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, secondBody.userId));
    expect(stored).toEqual([]);
  }
});
