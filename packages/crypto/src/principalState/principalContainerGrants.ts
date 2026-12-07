import { PrincipalCollectionKind } from "@tearleads/core";
import {
  normalizePrincipalCollection,
  type PrincipalCollection,
  principalCollectionRoot,
} from "./principalCollectionKeying";
import { throwPrincipalPolicyValidationError } from "./principalPolicyValidationError";
import type { PrincipalContainerGrant } from "./principalStateTypes";

const GRANTS: PrincipalCollection<PrincipalContainerGrant> = {
  kind: PrincipalCollectionKind.GRANTS,
  runLength: 2048,
  pick: (grant) => ({
    accessLevel: grant.accessLevel,
    containerId: grant.containerId,
  }),
  key: (grant) => grant.containerId,
  refuseOversize: () =>
    throwPrincipalPolicyValidationError(
      "invalid_shape",
      "Principal container grants are larger than a keying request carries",
    ),
};

export function normalizePrincipalContainerGrants(
  grants: ReadonlyArray<PrincipalContainerGrant>,
): PrincipalContainerGrant[] {
  return normalizePrincipalCollection(GRANTS, grants);
}

export async function computePrincipalContainerGrantRoot(
  grants: ReadonlyArray<PrincipalContainerGrant>,
): Promise<string> {
  return principalCollectionRoot(GRANTS, grants);
}
