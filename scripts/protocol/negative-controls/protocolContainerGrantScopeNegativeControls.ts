import { modelNegativeControls } from "./protocolNegativeControlConfig";
import type { NegativeControl } from "./protocolNegativeControlTypes";

export const CONTAINER_GRANT_SCOPE_NEGATIVE_CONTROLS: readonly NegativeControl[] =
  modelNegativeControls(
    "formal/tla/container-keying/ContainerGrantScope",
    `
    container-grant-names-organization | CheckGrantSubjectType=FALSE | NoOrganizationGrants | An organization principal is a signed policy principal, never a container grant subject.
    container-grant-names-foreign-group | CheckGrantOrganization=FALSE | GrantsStayWithinOrganization | A grant must not name a group from another organization.
    container-grant-names-inactive-user | CheckActiveRoster=FALSE | DirectUserGrantsRequireActiveRoster | A direct grant must name a user active in the container's organization.
    roster-removal-keeps-direct-grant | BlockDisableWithGrant=FALSE | DirectUserGrantsRequireActiveRoster | Removing a member while a direct container grant still names them leaves a grant for a user outside the organization.
    `,
  );
