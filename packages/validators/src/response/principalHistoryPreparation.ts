import { z } from "zod";
import { refinedSchema } from "../jsonSchema";
import {
  loosePlainObject,
  reportIssue,
  sha256HexStringSchema,
} from "../schema";
import { BillingErrorCodeSchema } from "./billing/organizationBilling";

/** Sent only after the attempted operation has rolled back completely. */
export const PrincipalHistoryPreparationResponseSchema = z.strictObject({
  code: z.literal("principal_history_preparation_pending"),
  committed: z.literal(false),
  progressToken: sha256HexStringSchema,
});

export const principalHistoryRollbackRefinement = {
  id: "response.principal-history-preparation-rollback",
  description:
    "A 503 with code principal_history_preparation_unavailable requires committed:false; other 503 responses do not guarantee rollback.",
} as const;

// Preserve the ordinary error envelope; only the exact code plus false marker
// proves rollback. Neither a generic 503 nor the marker alone is sufficient.
export const PrincipalHistoryPreparationFailureResponseSchema = refinedSchema(
  loosePlainObject({
    error: z.string(),
    code: z
      .literal([
        ...BillingErrorCodeSchema.values,
        "principal_history_preparation_unavailable",
      ])
      .optional(),
    committed: z.boolean().optional(),
  }),
  [principalHistoryRollbackRefinement],
  (value, context) => {
    if (
      value.code === "principal_history_preparation_unavailable" &&
      value.committed !== false
    ) {
      reportIssue(
        context,
        "Preparation refusal must prove the operation rolled back",
        "committed",
      );
    }
  },
);
