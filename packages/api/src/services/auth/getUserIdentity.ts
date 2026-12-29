import { userRootIdentityPops, users } from "@tearleads/api-shared/schema";
import type { UserIdentityResponse } from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import type { ApiServiceRuntime } from "../runtime";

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

  const rootIdentityPop =
    user.popVersion === 1 &&
    user.popSuite === "ml-dsa87-root-identity-pop-v1" &&
    user.popIdentityTrustDomain !== null &&
    user.popRootSigningKeyFingerprint !== null &&
    user.popRootRecoveryKeyFingerprint !== null &&
    user.popIdentityBundleFingerprint !== null &&
    user.popSignedAt !== null &&
    user.popSignature !== null &&
    user.popUserId !== null
      ? {
          identityBundleFingerprint: user.popIdentityBundleFingerprint,
          identityTrustDomain: user.popIdentityTrustDomain,
          rootRecoveryKeyFingerprint: user.popRootRecoveryKeyFingerprint,
          rootSigningKeyFingerprint: user.popRootSigningKeyFingerprint,
          signature: user.popSignature,
          signedAt: user.popSignedAt,
          suite: "ml-dsa87-root-identity-pop-v1" as const,
          userId: user.popUserId,
          version: 1 as const,
        }
      : undefined;

  return {
    userId,
    signingPublicKey: user.signingPublicKey,
    signingKeyFingerprint: user.signingKeyFingerprint,
    encapsulationPublicKey: user.encapsulationPublicKey,
    encapsulationKeyFingerprint: user.encapsulationKeyFingerprint,
    ...(rootIdentityPop === undefined ? {} : { rootIdentityPop }),
  };
}
