import { describeSchema } from "../jsonSchemaAnnotations";
import {
  CommitOrganizationGroupPolicyConflictResponseSchema,
  MemberKeysStaleErrorResponseSchema,
  OrganizationGroupConflictResponseSchema,
} from "../response";

describeSchema(
  CommitOrganizationGroupPolicyConflictResponseSchema,
  "A group policy commit refused because the container mutations or carried-rekey stage it carries are stale or invalid.",
);

describeSchema(
  OrganizationGroupConflictResponseSchema,
  "A group was not created or deleted, because something has changed since the request was signed.",
);

describeSchema(
  MemberKeysStaleErrorResponseSchema,
  "A 409 because a new policy state wraps its key for a key that a member no longer uses. Nothing was committed.",
  {
    userIds:
      "All members of that policy whose keys are newer. If the request has several policies, a repeat can be refused for another one.",
  },
);
