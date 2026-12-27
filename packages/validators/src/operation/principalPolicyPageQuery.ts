import { z } from "zod";
import { registerJsonSchemaFragment } from "../jsonSchema";
import { sha256HexStringSchema } from "../schema";

const cursorJsonSchema = {
  type: "integer",
  minimum: 0,
  maximum: Number.MAX_SAFE_INTEGER,
} as const;
const cursorInput = registerJsonSchemaFragment(
  z.union([z.string(), z.number()]).refine((value) => {
    if (typeof value === "string" && !/^(0|[1-9][0-9]*)$/.test(value))
      return false;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed >= 0;
  }),
  cursorJsonSchema,
);
const afterVersion = registerJsonSchemaFragment(
  cursorInput.transform(Number),
  cursorJsonSchema,
);

const headVersion = registerJsonSchemaFragment(
  cursorInput.transform(Number).refine((value) => value >= 1),
  { ...cursorJsonSchema, minimum: 1 },
);

// Arrives as a string over HTTP and as a boolean from typed clients; normalized
// to a boolean at the boundary while the OpenAPI view stays a boolean.
const resumeFlagSchema = registerJsonSchemaFragment(
  z
    .union([z.boolean(), z.literal(["true", "false"])])
    .transform((value) => value === true || value === "true"),
  { type: "boolean" },
);

/**
 * `stateHash` and `afterVersion` pin delivery to one exact head. The
 * `ifVersion` and `ifStateHash` pair makes an unpinned discovery read
 * conditional: when the live head is exactly that pair, the reply carries the
 * head alone. When `resume` is also true and the live head advanced past
 * `(ifVersion, ifStateHash)`, the reply begins after `ifVersion` instead of
 * version 0. The API refuses a partial pair or one combined with a pin, as it
 * refuses a cursor without a pin or `resume` without a conditional head pair.
 */
export const PrincipalPolicyPageQuerySchema = z.strictObject({
  afterVersion: afterVersion.optional(),
  stateHash: sha256HexStringSchema.optional(),
  ifVersion: headVersion.optional(),
  ifStateHash: sha256HexStringSchema.optional(),
  resume: resumeFlagSchema.optional(),
});

export type PrincipalPolicyPageQuery = z.infer<
  typeof PrincipalPolicyPageQuerySchema
>;
