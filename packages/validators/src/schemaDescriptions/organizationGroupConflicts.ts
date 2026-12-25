import { describeSchema } from "../jsonSchemaAnnotations";
import {
  MemberKeysStaleErrorResponseSchema,
  OrganizationGroupConflictResponseSchema,
} from "../response";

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
