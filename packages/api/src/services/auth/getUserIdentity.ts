import { userRootIdentityPops, users } from "@tearleads/api-shared/schema";
import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import type {
  TransparencyProofEnvelope,
  UserIdentityResponse,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import { reportBackgroundFailure } from "../../diagnostics/reportBackgroundFailure";
import { resolveActiveTransparencyLogId } from "../../workflows/transparency/activeLog";
import { prepareCanonicalTransparencyLeaf } from "../../workflows/transparency/leafValidate";
import {
  buildTransparencyProofEnvelope,
  resolveTransparencySigningKey,
} from "../../workflows/transparency/proofEnvelope";
import { TransparencyLogError } from "../../workflows/transparency/readLog";
import type { ApiServiceRuntime } from "../runtime";

export class GetUserIdentityError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 404 | 409 | 500 | 503,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

interface RootIdentityPopLeafInput {
  readonly identityBundleFingerprint: string;
  readonly rootRecoveryKeyFingerprint: string;
  readonly rootSigningKeyFingerprint: string;
  readonly statementHash: string;
  readonly userId: string;
}

async function resolveIdentityTransparencyProof(
  runtime: ApiServiceRuntime,
  pop: RootIdentityPopLeafInput,
  knownCheckpoints: KnownTransparencyCheckpoints | undefined,
): Promise<TransparencyProofEnvelope | undefined> {
  const activeLogId =
    runtime.transparencyLogId === undefined
      ? resolveActiveTransparencyLogId()
      : runtime.transparencyLogId;
  if (activeLogId === null) {
    return undefined;
  }
  const leaf = await prepareCanonicalTransparencyLeaf({
    identityBundleFingerprint: pop.identityBundleFingerprint,
    leafKind: "root_identity_pop",
    rootRecoveryKeyFingerprint: pop.rootRecoveryKeyFingerprint,
    rootSigningKeyFingerprint: pop.rootSigningKeyFingerprint,
    statementHash: pop.statementHash,
    userId: pop.userId,
  });
  try {
    return await buildTransparencyProofEnvelope({
      db: runtime.db,
      ...(knownCheckpoints === undefined ? {} : { knownCheckpoints }),
      logId: activeLogId,
      reportFailure:
        runtime.reportTransparencyFailure ?? reportBackgroundFailure,
      requiredLeafHashes: [leaf.leafHash],
      signingKey: () =>
        resolveTransparencySigningKey(
          activeLogId,
          runtime.transparencySigningKeys,
        ),
    });
  } catch (error) {
    if (error instanceof TransparencyLogError) {
      // Reserve 404 exclusively for unknown users (`device_chain_history.rs`
      // treats 404 as user-not-found); map missing/inactive log config to 503.
      throw new GetUserIdentityError(
        error.message,
        error.status === 404 ? 503 : error.status,
        { cause: error },
      );
    }
    throw error;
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

  const transparencyProof = await resolveIdentityTransparencyProof(
    runtime,
    {
      identityBundleFingerprint: user.popIdentityBundleFingerprint,
      rootRecoveryKeyFingerprint: user.popRootRecoveryKeyFingerprint,
      rootSigningKeyFingerprint: user.popRootSigningKeyFingerprint,
      statementHash: user.popStatementHash,
      userId: user.popUserId,
    },
    options.knownCheckpoints,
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
