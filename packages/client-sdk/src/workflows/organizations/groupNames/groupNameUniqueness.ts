import {
  KeyingVerificationError,
  type PrincipalPolicyExternalAuthority,
  type VerifiedPrincipalPolicy,
} from "@tearleads/crypto";
import type { PrincipalPolicyBundleResponse } from "@tearleads/validators/response";
import { throwKeyingVerificationErrorWithContext } from "../../../data/keyingProjectionVerification/error";
import { KeyingCheckpointRepository } from "../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import { PrincipalPolicyBundleRepository } from "../../../data/persistence/principalPolicy/principalPolicyBundleRepository";
import {
  type OrganizationAuthorityDescriptor,
  principalHeadMatchesReference,
} from "../../../data/principalContracts/organizationAuthorityDescriptor";
import {
  principalPolicyReferenceFromBundle,
  verifyPrincipalPolicyBundleWithExternalOrganizationAdmins,
} from "../../../data/principalContracts/principalPolicyAdminSigners";
import {
  canonicalGroupNameKey,
  type GroupPolicyNameReader,
  readGroupPolicyPayloadName,
} from "../../../data/principals/principalPolicyRequest";
import {
  collectPrincipalPolicySignerPublicKeys,
  publishVerifiedPrincipalPolicy,
} from "../../../data/principals/principalPolicyVerification";
import type { SecurityIncidentReporter } from "../../../data/shared/securityIncidents";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import type { TrustedUserIdentityResolver } from "../../../data/trustedUserIdentity";
import type { CurrentPrincipalPolicyReader } from "../../principals/currentPrincipalPolicyReader";
import { GroupMetadataUnreadableError } from "../groupMetadata/groupMetadataAccess";
import { assertGroupMetadataBinding } from "../groupMetadata/groupMetadataBinding";

export interface DirectoryGroupWalkInput {
  readonly readEncryptedName?: GroupPolicyNameReader | undefined;
  readonly apiClient: CurrentPrincipalPolicyReader;
  readonly descriptor: OrganizationAuthorityDescriptor;
  readonly execSql: ExecSql;
  readonly externalAuthority: PrincipalPolicyExternalAuthority;
  readonly organizationId: string;
  readonly reportSecurityIncident: SecurityIncidentReporter;
  readonly resolveTrustedUserIdentity: TrustedUserIdentityResolver;
  /** The walk's lifetime, checked inside every pin write. */
  readonly stillCurrent?: (() => boolean) | undefined;
}

type DirectoryGroupHead = OrganizationAuthorityDescriptor["groupHeads"][number];

interface VerifiedDirectoryGroup {
  readonly bundle: PrincipalPolicyBundleResponse;
  /** Null when the signed name does not decrypt for any member. */
  readonly name: string | null;
  readonly nameKey: string | null;
  readonly policy: VerifiedPrincipalPolicy;
}

/**
 * Loads one directory group at its committed head: from the local retained
 * bundles when they already hold that head, and from the API otherwise.
 */
async function loadDirectoryGroupBundle(
  input: DirectoryGroupWalkInput,
  head: DirectoryGroupHead,
) {
  const localCheckpoint = await new KeyingCheckpointRepository(
    input.execSql,
  ).loadPrincipalPolicyCheckpoint("group", head.principalId);
  const cached = await new PrincipalPolicyBundleRepository(
    input.execSql,
  ).loadPrincipalPolicyBundleForReference(head, localCheckpoint);
  const bundle =
    cached ??
    (await input.apiClient.getCurrentPrincipalPolicy(
      "group",
      head.principalId,
    ));
  if (!bundle) {
    throw new Error(
      `Organization directory group ${head.principalId} could not be loaded`,
    );
  }
  if (
    !principalHeadMatchesReference(
      principalPolicyReferenceFromBundle(bundle),
      head,
    )
  ) {
    // Head drift is reachable by a concurrent admin mutation, so it is a
    // plain error to retry on, not an incident (as in the share path). The
    // typed errors stay for signature and projection failures.
    throw new Error(
      "Organization directory group policy does not match the signed organization directory",
    );
  }
  return { bundle, localCheckpoint };
}

/**
 * A bundle served from local retention was verified when it was retained, and
 * is verified again here on purpose: the re-check costs local CPU only, and it
 * keeps the name a group vouches for independent of what any earlier caller
 * trusted at retention time.
 */
export async function verifyDirectoryGroup(
  input: DirectoryGroupWalkInput,
  head: DirectoryGroupHead,
): Promise<VerifiedDirectoryGroup> {
  const { bundle, localCheckpoint } = await loadDirectoryGroupBundle(
    input,
    head,
  );
  const signerPublicKeys = await collectPrincipalPolicySignerPublicKeys({
    bundle,
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
  });
  if ("error" in signerPublicKeys) {
    throw new Error(
      `Organization directory group signer key could not be loaded (${signerPublicKeys.error})`,
    );
  }
  const verified =
    await verifyPrincipalPolicyBundleWithExternalOrganizationAdmins({
      bundle,
      expectedReference: head,
      loadExternalAuthority: async () => input.externalAuthority,
      localCheckpoint,
      signerPublicKeys: signerPublicKeys.signerPublicKeys,
    });
  if (!verified.ok) {
    throwKeyingVerificationErrorWithContext(
      verified.error,
      "Organization directory group verification failed",
    );
  }
  await publishVerifiedPrincipalPolicy({
    bundle,
    resolveTrustedUserIdentity: input.resolveTrustedUserIdentity,
    stillCurrent: input.stillCurrent,
  });
  assertGroupMetadataBinding(bundle, input.descriptor);
  const name = await readDirectoryGroupName(input, bundle);
  return {
    bundle,
    name,
    nameKey: name === null ? null : canonicalGroupNameKey(name),
    policy: verified.value,
  };
}

/**
 * A verified group whose name no member can open has no name to select by. The
 * walk isolates it rather than failing every name in the organization, but it
 * still records the incident: only a dishonest admin signs such a name.
 */
async function readDirectoryGroupName(
  input: Pick<
    DirectoryGroupWalkInput,
    "readEncryptedName" | "reportSecurityIncident" | "organizationId"
  >,
  bundle: Parameters<typeof readGroupPolicyPayloadName>[0],
): Promise<string | null> {
  try {
    return await readGroupPolicyPayloadName(bundle, input.readEncryptedName);
  } catch (error) {
    if (!(error instanceof GroupMetadataUnreadableError)) throw error;
    await input.reportSecurityIncident(
      new KeyingVerificationError(
        "invalid_shape",
        "Signed group name does not open under the cited metadata key",
      ),
      {
        evidenceHashes: { stateHash: bundle.currentState.stateHash },
        objectId: bundle.currentState.principalId,
        objectKind: "principal",
        operation: "organization.groupName",
        organizationId: input.organizationId,
      },
    );
    return null;
  }
}
