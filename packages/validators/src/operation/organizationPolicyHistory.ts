import { z } from "zod";
import { registerJsonSchemaFragment } from "../jsonSchema";
import { OptionalKnownTransparencyCheckpointsHeadersSchema } from "../request";
import {
  OrganizationPolicyHistoryResponseSchema,
  OrganizationPresentationFailureResponseSchema,
} from "../response";
import {
  PrincipalHistoryPreparationFailureResponseSchema,
  PrincipalHistoryPreparationResponseSchema,
  principalHistoryRollbackRefinement,
} from "../response/principalHistoryPreparation";
import { nonEmptyStringSchema } from "../schema";
import { transparencyProofOperationRefinements } from "../transparencyRefinements";
import { defineJsonOperation, operationFailures } from "./definition";
import { OrganizationPathParamsSchema } from "./organizations";
import { PrincipalPolicyPageQuerySchema } from "./principalPolicyPageQuery";

export const getOrganizationPolicyHistoryOperation = defineJsonOperation({
  auth: "session",
  ...operationFailures([400, 401, 403, 404, 409, 500, 503], {
    403: OrganizationPresentationFailureResponseSchema,
    404: OrganizationPresentationFailureResponseSchema,
    503: PrincipalHistoryPreparationFailureResponseSchema,
  }),
  headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
  id: "organizations.policyHistory.get",
  summary: "Page organization policy history",
  description:
    "Pages the organization's signed policy history up to an exact head, with public group policy snapshots, so clients can verify and display what changed and who signed it. Any organization member may call it. A 202 asks the client to retry the identical request after the server prepares that history.",
  method: "GET",
  params: OrganizationPathParamsSchema,
  path: "/organizations/{organizationId}/policy-history",
  query: z.strictObject({
    stateHash: nonEmptyStringSchema,
    beforeVersion: registerJsonSchemaFragment(
      PrincipalPolicyPageQuerySchema.shape.afterVersion
        .unwrap()
        .refine((value) => value >= 2),
      { type: "integer", minimum: 2, maximum: Number.MAX_SAFE_INTEGER },
    ).optional(),
    afterVersion: registerJsonSchemaFragment(
      PrincipalPolicyPageQuerySchema.shape.afterVersion
        .unwrap()
        .refine((value) => value >= 1),
      { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
    ).optional(),
  }),
  responses: {
    200: OrganizationPolicyHistoryResponseSchema,
    202: PrincipalHistoryPreparationResponseSchema,
  },
  runtimeRefinements: [
    principalHistoryRollbackRefinement,
    ...transparencyProofOperationRefinements,
  ],
});
