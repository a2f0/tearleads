import type {
  OrganizationContainerGrant,
  OrganizationContainerGrants,
  OrganizationUserDetail,
} from "@tearleads/client-sdk";
import { useMemo } from "react";

/**
 * A grant with the name of its person. The field is required, so a grant that
 * nobody looked the name up for cannot be shown.
 */
export interface NamedGrant extends OrganizationContainerGrant {
  /** The roster profile name, or null for a group or without a profile. */
  readonly personName: string | null;
}

export interface NamedGrants
  extends Omit<OrganizationContainerGrants, "grants"> {
  readonly grants: ReadonlyArray<NamedGrant>;
}

export interface NamedUserDetail
  extends Omit<OrganizationUserDetail, "grants"> {
  readonly grants: {
    readonly directGrants: ReadonlyArray<NamedGrant>;
    readonly groupGrants: ReadonlyArray<NamedGrant>;
  };
}

interface ShownGrants {
  readonly grants: OrganizationContainerGrants | null;
  readonly profileDisplayNamesByUserId: ReadonlyMap<string, string>;
  readonly selectedGrant: OrganizationContainerGrant | null;
  readonly userDetail: OrganizationUserDetail | null;
}

/** Everything that the views show grants from, with the names of the people. */
export function useNamedGrants({
  grants,
  profileDisplayNamesByUserId: names,
  selectedGrant,
  userDetail,
}: ShownGrants) {
  return useMemo(() => {
    const named = (grant: OrganizationContainerGrant): NamedGrant => ({
      ...grant,
      personName:
        grant.subjectType === "user"
          ? (names.get(grant.userId ?? grant.subjectId) ?? null)
          : null,
    });
    return {
      grants: grants && { ...grants, grants: grants.grants.map(named) },
      selectedGrant: selectedGrant && named(selectedGrant),
      userDetail: userDetail && {
        ...userDetail,
        grants: {
          directGrants: userDetail.grants.directGrants.map(named),
          groupGrants: userDetail.grants.groupGrants.map(named),
        },
      },
    };
  }, [grants, names, selectedGrant, userDetail]);
}
