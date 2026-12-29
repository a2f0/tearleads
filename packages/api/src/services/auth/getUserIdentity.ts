import { userRootIdentityPops, users } from "@tearleads/api-shared/schema";
import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import type { UserIdentityResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import type { ApiServiceRuntime } from "../runtime";
import { resolveServiceTransparencyProof } from "../transparency/proofAttachment";

export class GetUserIdentityError extends Error {
  constructor(
    message: string,
    readonly status: 404,
  ) {
    super(message);
  }
}

export async function getUserIdentity(
  runtime: ApiServiceRuntime,
  userId: string,
  options: {
    readonly knownCheckpoints?: KnownTransparencyCheckpoints | undefined;
  } = {},
): Promise<UserIdentityResponse> {
  const [user] = await runtime.db
    .select({
      encapsulationKeyFingerprint: users.encapsulationKeyFingerprint,
      encapsulationPublicKey: users.encapsulationPublicKey,
      popIdentityBundleFingerprint:
        userRootIdentityPops.identityBundleFingerprint,
      popIdentityTrustDomain: userRootIdentityPops.identityTrustDomain,
      popRootRecoveryKeyFingerprint:
        userRootIdentityPops.rootRecoveryKeyFingerprint,
      popRootSigningKeyFingerprint:
        userRootIdentityPops.rootSigningKeyFingerprint,
      popSignature: userRootIdentityPops.signature,
      popSignedAt: userRootIdentityPops.signedAt,
      popStatementHash: userRootIdentityPops.statementHash,
      popSuite: userRootIdentityPops.suite,
      popUserId: userRootIdentityPops.userId,
      popVersion: userRootIdentityPops.version,
      signingPublicKey: users.signingPublicKey,
      signingKeyFingerprint: users.fingerprint,
    })
    .from(users)
    .leftJoin(userRootIdentityPops, eq(userRootIdentityPops.userId, users.id))
    .where(eq(users.id, userId));

  if (!user) {
    throw new GetUserIdentityError("User not found", 404);
  }

  if (
    user.popVersion !== 1 ||
    user.popSuite !== "ml-dsa87-root-identity-pop-v1" ||
    user.popIdentityTrustDomain === null ||
    user.popRootSigningKeyFingerprint === null ||
    user.popRootRecoveryKeyFingerprint === null ||
    user.popIdentityBundleFingerprint === null ||
    user.popSignedAt === null ||
    user.popStatementHash === null ||
    user.popSignature === null ||
    user.popUserId === null
  ) {
    throw new Error(
      `Stored user identity ${userId} is missing required rootIdentityPop`,
    );
  }

  const transparencyProof = await resolveServiceTransparencyProof(
    runtime,
    [
      {
        identityBundleFingerprint: user.popIdentityBundleFingerprint,
        leafKind: "root_identity_pop",
        rootRecoveryKeyFingerprint: user.popRootRecoveryKeyFingerprint,
        rootSigningKeyFingerprint: user.popRootSigningKeyFingerprint,
        statementHash: user.popStatementHash,
        userId: user.popUserId,
      },
    ],
    { knownCheckpoints: options.knownCheckpoints },
  );

  return {
    userId,
    signingPublicKey: user.signingPublicKey,
    signingKeyFingerprint: user.signingKeyFingerprint,
    encapsulationPublicKey: user.encapsulationPublicKey,
    encapsulationKeyFingerprint: user.encapsulationKeyFingerprint,
    rootIdentityPop: {
      identityBundleFingerprint: user.popIdentityBundleFingerprint,
      identityTrustDomain: user.popIdentityTrustDomain,
      rootRecoveryKeyFingerprint: user.popRootRecoveryKeyFingerprint,
      rootSigningKeyFingerprint: user.popRootSigningKeyFingerprint,
      signature: user.popSignature,
      signedAt: user.popSignedAt,
      suite: "ml-dsa87-root-identity-pop-v1" as const,
      userId: user.popUserId,
      version: 1 as const,
    },
    ...(transparencyProof === undefined ? {} : { transparencyProof }),
  };
}
