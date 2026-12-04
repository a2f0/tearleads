import type { VerifiedContainerAccessManifest } from "@tearleads/crypto";
import type { ContainerWriterProjectionResponse } from "@tearleads/validators/response";
import {
  collectContainerWriterProjectionPrincipalPolicies,
  type PrincipalPolicyCache,
} from "../../../keyingProjectionVerification";
import { openPrincipalPolicyBundleReader } from "../../../persistence/principalPolicy/principalPolicyBundleRepository";
import type { UnwrapSecretKey } from "../../../shared/unwrapSecretKeys";
import type { ExecSql } from "../../../sqlite/sqlSchema";
import type { ProjectionVerificationOptions } from "../projection/projectionVerificationOptions";
import { resolveProjectionVerifier } from "../projection/projectionVerificationOptions";

export type UnwrapContainerKekPathInput = {
  execSql?: ExecSql | undefined;
  knownContainerKeks?: ReadonlyMap<string, Uint8Array> | undefined;
  persistVerificationCheckpoints?: boolean | undefined;
  principalPolicyCache?: PrincipalPolicyCache | undefined;
  projection: ContainerWriterProjectionResponse;
  secretKey: UnwrapSecretKey;
  verifiedByHash?: Map<string, VerifiedContainerAccessManifest> | undefined;
} & ProjectionVerificationOptions;

export async function verifyContainerKekPathProjection(
  input: UnwrapContainerKekPathInput,
): Promise<void> {
  if (input.projection.path.length !== input.projection.containerKeks.length) {
    throw new Error(
      "Container writer projection path and KEKs are inconsistent",
    );
  }
  const resolveProjectionUserKey = resolveProjectionVerifier(
    input,
    "Container KEK unwrap",
  );
  if (
    input.trustedLocalProjection === true ||
    resolveProjectionUserKey === null
  ) {
    return;
  }

  await collectContainerWriterProjectionPrincipalPolicies({
    execSql: input.execSql,
    openPrincipalPolicyBundleReader,
    persistVerificationCheckpoints: input.persistVerificationCheckpoints,
    principalPolicyCache: input.principalPolicyCache,
    projection: input.projection,
    resolveUserKey: resolveProjectionUserKey,
    stillCurrent: input.stillCurrent,
    verifiedByHash: input.verifiedByHash,
    warmReferencedPrincipalPolicies: input.warmReferencedPrincipalPolicies,
  });
}
