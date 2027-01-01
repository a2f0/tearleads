import { db } from "@tearleads/api-shared/postgres";
import { users } from "@tearleads/api-shared/schema";
import { toFingerprint } from "@tearleads/crypto";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import { isRegistrationResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { submitRegistration } from "./api";
import { authenticate } from "./authenticate";

export interface RegisterUserOptions {
  readonly identityTrustDomain?: string | undefined;
  readonly includeRosterProfileDocument?: boolean | undefined;
}

async function submitUserRegistration(
  user: TestUser,
  options: RegisterUserOptions = {},
) {
  user.fingerprint = await toFingerprint(user.signing.signingPublicKey);

  const res = await submitRegistration(
    user.signing.signingPublicKey,
    user.signing.signingPrivateKey,
    user.kem.publicKey,
    {
      device: user.device,
      ...(options.identityTrustDomain === undefined
        ? {}
        : { identityTrustDomain: options.identityTrustDomain }),
      ...(options.includeRosterProfileDocument
        ? { includeRosterProfileDocument: true }
        : {}),
      onGenesisStateHash: (stateHash) => {
        user.userDeviceStateHash = stateHash;
        user.userKeyEpoch = 1;
      },
      userKeyEpochSecret: user.userKeyEpochSecret,
    },
  );
  if (res.status !== 200) {
    throw new Error(
      `submitRegistration failed with status ${res.status}: ${await res.text()}`,
    );
  }

  const body = await res.json();
  invariant(isRegistrationResponse(body), "expected register response");
  user.userId = body.userId;
  user.rootContainerId = body.rootContainerId;
  return body;
}

export async function registerUser(
  user: TestUser,
  options: RegisterUserOptions = {},
): Promise<string> {
  return (await submitUserRegistration(user, options)).challenge;
}

export async function registerAndAuthenticateWithRosterProfile(
  user: TestUser,
): Promise<{
  readonly organizationId: string;
  readonly rosterProfileDocumentId: string;
}> {
  const registered = await submitUserRegistration(user, {
    includeRosterProfileDocument: true,
  });
  await authenticate(user);
  invariant(
    registered.rosterProfileDocumentId,
    "expected provisioned roster profile document",
  );
  return {
    organizationId: registered.organizationId,
    rosterProfileDocumentId: registered.rosterProfileDocumentId,
  };
}

export async function registerAndAuthenticate(
  user: TestUser,
  options: RegisterUserOptions = {},
): Promise<void> {
  await registerUser(user, options);
  await authenticate(user);
}

/** A fresh test user, registered and signed in. */
export async function registeredUser(): Promise<TestUser> {
  const user = createTestUser();
  await registerAndAuthenticate(user);
  return user;
}

/** Registers and signs in `user`, returning its default organization's id. */
export async function registerAndAuthenticateWithOrganization(
  user: TestUser,
  options: RegisterUserOptions = {},
): Promise<string> {
  await registerAndAuthenticate(user, options);
  const [row] = await db
    .select({ organizationId: users.defaultOrganizationId })
    .from(users)
    .where(eq(users.id, user.userId));
  invariant(row, "expected registered user row");
  return row.organizationId;
}
