import type {
  CommitOrganizationGroupPolicyRequest,
  CreateOrganizationGroupWithPolicyRequest,
  DeleteOrganizationGroupRequest,
} from "@tearleads/validators/request";

export type AuthoredPrincipalMutation =
  | {
      readonly kind: "compound";
      readonly groupId: string;
      readonly request: CommitOrganizationGroupPolicyRequest;
    }
  | {
      readonly kind: "group-create";
      readonly groupId: string;
      readonly request: CreateOrganizationGroupWithPolicyRequest;
    }
  | {
      readonly kind: "group-delete";
      readonly groupId: string;
      readonly request: DeleteOrganizationGroupRequest;
    };
