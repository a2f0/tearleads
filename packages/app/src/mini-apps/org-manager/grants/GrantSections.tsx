import { useMemo } from "react";
import {
  MiniAppSection,
  MiniAppSectionHeading,
} from "../../../components/mini-app/MiniAppLayout";
import { useAppFeatureFlags } from "../../../providers/feature-flags/AppFeatureFlagsProvider";
import { useExplorerVisibleContainerIds } from "../../../stores/explorer/useExplorerVisibleContainerIds";
import { useOptionalMiniAppBusActions } from "../../shared/bus/bus";
import { createOpenExplorerFolderRequest } from "../../shared/bus/openExplorerFolder";
import { useGrantRowMenu } from "../../shared/grants/useGrantRowMenu";
import { ORG_MANAGER_LABELS } from "../labels";
import type { OrgManagerGrantRouteRef } from "../routes";
import { GrantTable } from "./GrantTable";
import type { NamedGrant } from "./namedGrants";
import { withoutOrganizationMetadataSystemGrants } from "./systemGrants";

interface GrantSectionDescriptor {
  className?: string | undefined;
  emptyLabel: string;
  grants: ReadonlyArray<NamedGrant>;
  hidePrincipalColumn?: boolean | undefined;
  label: string;
}

/**
 * The grant sections shared by the Grants view, the roster user detail, and
 * the group detail: one titled GrantTable per section (in the caller's order),
 * all wired to a single grant context menu. With the
 * `hide-org-manager-system-grants` flag on, the organization metadata system
 * grants are left out of every section.
 */
export function GrantSections({
  canRevokeGrants,
  memberGroupId,
  mutating,
  openGrantRoute,
  referenceGrants,
  revokeGrant,
  sections,
}: {
  canRevokeGrants: boolean;
  memberGroupId: string | null;
  mutating: boolean;
  openGrantRoute: (grantRef: OrgManagerGrantRouteRef) => void;
  /** Full organization grants when the visible sections omit the Members grant. */
  referenceGrants?: ReadonlyArray<NamedGrant> | undefined;
  revokeGrant: (grant: NamedGrant) => void;
  sections: ReadonlyArray<GrantSectionDescriptor>;
}) {
  const busActions = useOptionalMiniAppBusActions();
  const visibleExplorerContainerIds = useExplorerVisibleContainerIds();
  const { grantRowMenu, openGrantRowMenu } = useGrantRowMenu<NamedGrant>({
    onOpen: (grant) =>
      openGrantRoute({
        containerId: grant.containerId,
        subjectId: grant.subjectId,
        subjectType: grant.subjectType,
      }),
    openFolder: busActions
      ? {
          canOpen: (grant) =>
            visibleExplorerContainerIds === null ||
            visibleExplorerContainerIds.has(grant.containerId),
          label: ORG_MANAGER_LABELS.openFolderAction,
          onOpen: (grant) =>
            busActions.openMiniApp(
              createOpenExplorerFolderRequest(grant.containerId),
            ),
        }
      : undefined,
    revoke: {
      canRevoke: (grant) => canRevokeGrants && !grant.isBuiltin && !mutating,
      label: ORG_MANAGER_LABELS.revoke,
      onRevoke: revokeGrant,
    },
  });
  const visibleSections = useVisibleGrantSections(
    sections,
    memberGroupId,
    referenceGrants,
  );

  return (
    <>
      {visibleSections.map((section) => (
        <MiniAppSection className={section.className} key={section.label}>
          <MiniAppSectionHeading>{section.label}</MiniAppSectionHeading>
          <GrantTable
            canRevokeGrants={canRevokeGrants}
            emptyLabel={section.emptyLabel}
            grants={section.grants}
            hidePrincipalColumn={section.hidePrincipalColumn}
            label={section.label}
            mutating={mutating}
            openGrantContextMenu={openGrantRowMenu}
            openGrantRoute={openGrantRoute}
            revokeGrant={revokeGrant}
          />
        </MiniAppSection>
      ))}
      {grantRowMenu}
    </>
  );
}

function useVisibleGrantSections(
  sections: ReadonlyArray<GrantSectionDescriptor>,
  memberGroupId: string | null,
  referenceGrants?: ReadonlyArray<NamedGrant>,
): ReadonlyArray<GrantSectionDescriptor> {
  const { isEnabled } = useAppFeatureFlags();
  const hideSystemGrants = isEnabled("hide-org-manager-system-grants");

  return useMemo(() => {
    if (!hideSystemGrants) {
      return sections;
    }

    const visibleGrants = withoutOrganizationMetadataSystemGrants(
      sections.map((section) => section.grants),
      memberGroupId,
      referenceGrants,
    );
    return sections.map((section, index) => ({
      ...section,
      grants: visibleGrants[index] ?? section.grants,
    }));
  }, [hideSystemGrants, memberGroupId, referenceGrants, sections]);
}
