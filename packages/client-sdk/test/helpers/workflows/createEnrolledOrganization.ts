import type { EncapsulationKeyPair, SigningKeyPair } from "@tearleads/crypto";
import {
  createExecSql,
  type ExecSql,
} from "../../../src/data/sqlite/sqlSchema";
import { loadUserDeviceEnrollment } from "../../../src/data/trustedUserIdentity";
import {
  type CreateOrganizationInput,
  createOrganization,
} from "../../../src/workflows/registration/organizationCreation/createOrganization";
import {
  seedTestUserDeviceEnrollment,
  testDeviceSignerForSeededExecSql,
} from "../data/seedUserDeviceEnrollment";

const enrollmentSeedQueue = new WeakMap<ExecSql, Promise<void>>();

export async function createEnrolledOrganization(
  input: CreateOrganizationInput & {
    encapsulationKeyPair: EncapsulationKeyPair;
    signingKeyPair: SigningKeyPair;
  },
) {
  const execSql = input.execSql ?? createExecSql(input.dbClient);
  const previous = enrollmentSeedQueue.get(execSql) ?? Promise.resolve();
  const next = previous.then(async () => {
    const existing = await loadUserDeviceEnrollment(execSql, {
      identityTrustDomain: input.identityTrustDomain,
      userId: input.userId,
    });
    if (existing?.status !== "enrolled") {
      await seedTestUserDeviceEnrollment(execSql, {
        encapsulationKeyPair: input.encapsulationKeyPair,
        identityTrustDomain: input.identityTrustDomain,
        signingKeyPair: input.signingKeyPair,
        userId: input.userId,
      });
    }
  });
  enrollmentSeedQueue.set(
    execSql,
    next.catch(() => undefined),
  );
  await next;
  const deviceSigner =
    input.deviceSigner ??
    ("getUserDeviceChainResult" in input.apiClient &&
    typeof input.apiClient.getUserDeviceChainResult === "function"
      ? undefined
      : testDeviceSignerForSeededExecSql(execSql));
  return createOrganization({
    ...input,
    ...(deviceSigner ? { deviceSigner } : {}),
  });
}
