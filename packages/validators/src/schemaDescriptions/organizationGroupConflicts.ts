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
      "The members of that policy whose keys are newer. The refused request names all of them.",
  },
);
