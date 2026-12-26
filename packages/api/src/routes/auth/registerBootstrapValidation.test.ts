import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { users } from "@tearleads/api-shared/schema";
import { generateUserDeviceKeys } from "@tearleads/crypto";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import {
  buildRegistrationRequest,
  expectRegistrationRejected,
  postRegistration,
} from "../../../test/helpers/auth/registrationFixtures";

test("POST /auth/register rejects initial org policies that do not bootstrap the registering user as sole admin", async () => {
  const { body } = await buildRegistrationRequest();
  const onlyProjectionMember = body.initialOrganizationPolicy.projection[0];
  invariant(onlyProjectionMember, "expected initial org projection member");

  await expectRegistrationRejected(
    {
      ...body,
      initialOrganizationPolicy: {
        ...body.initialOrganizationPolicy,
        projection: [{ ...onlyProjectionMember, role: "member" }],
      },
    },
    400,
    {
      error:
        "initialOrganizationPolicy projection must contain the registering user as sole admin",
    },
  );
});

test("POST /auth/register rejects malformed initial root container event records", async () => {
  const { body } = await buildRegistrationRequest();

  await expectRegistrationRejected(
    {
      ...body,
      initialRootContainer: {
        ...body.initialRootContainer,
        event: { ...body.initialRootContainer.event, version: "2" },
      },
    },
    400,
    { error: "Initial root container event.version is invalid" },
  );
});

test("POST /auth/register rejects malformed initial root container KEK records", async () => {
  const { body } = await buildRegistrationRequest();

  await expectRegistrationRejected(
    {
      ...body,
      initialRootContainer: {
        ...body.initialRootContainer,
        keyEpoch: { ...body.initialRootContainer.keyEpoch, keyEpoch: "1" },
      },
    },
    400,
    { error: "Initial root container key epoch.keyEpoch is invalid" },
  );
});

test("POST /auth/register rejects missing initial root user recipient keys", async () => {
  const { body } = await buildRegistrationRequest();
  const initialRootContainer = { ...body.initialRootContainer };
  delete initialRootContainer.userRecipientKeys;

  await expectRegistrationRejected({ ...body, initialRootContainer }, 400, {
    error: "Initial root container user recipient keys is invalid",
  });
});

test("POST /auth/register rejects an invalid initialUserDeviceState without persisting a user", async () => {
  const { body } = await buildRegistrationRequest();

  const originalSig = body.initialUserDeviceState.link.state.signature;
  const tamperedSig = `${originalSig[0] === "A" ? "B" : "A"}${originalSig.slice(1)}`;
  await expectRegistrationRejected(
    {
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
    },
    400,
    { error: expect.stringContaining("Invalid initialUserDeviceState") },
  );
  const stored = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, body.userId));
  expect(stored).toEqual([]);
});

test("POST /auth/register rejects a genesis device signing key already claimed by an existing root or device", async () => {
  const firstDevice = generateUserDeviceKeys();
  const first = await buildRegistrationRequest({ device: firstDevice });
  expect((await postRegistration(first.body)).status).toBe(200);

  for (const mode of ["existingRoot", "existingDevice"] as const) {
    const collidingSigningKeyPair =
      mode === "existingRoot"
        ? {
            signingPrivateKey: first.signingPrivateKey,
            signingPublicKey: first.signingPublicKey,
          }
        : firstDevice.signingKeyPair;
    const second = await buildRegistrationRequest({
      device: {
        ...generateUserDeviceKeys(),
        signingKeyPair: collidingSigningKeyPair,
      },
    });
    await expectRegistrationRejected(second.body, 400, {
      error:
        "A device signing key in initialUserDeviceState is already registered",
    });
    const stored = await db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.id, second.body.userId));
    expect(stored).toEqual([]);
  }
});
