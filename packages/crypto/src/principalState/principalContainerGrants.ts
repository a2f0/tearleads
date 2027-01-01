import { PrincipalCollectionKind } from "@tearleads/core";
import {
  principalCollection,
  refusesOversize,
} from "./principalCollectionKeying";
import type { PrincipalContainerGrant } from "./principalStateTypes";

export const {
  normalize: normalizePrincipalContainerGrants,
  root: computePrincipalContainerGrantRoot,
} = principalCollection<PrincipalContainerGrant>({
  kind: PrincipalCollectionKind.GRANTS,
  runLength: 2048,
  pick: (grant) => ({
    accessLevel: grant.accessLevel,
    containerId: grant.containerId,
  }),
  key: (grant) => grant.containerId,
  refuseOversize: refusesOversize("Principal container grants are"),
});
