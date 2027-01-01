import { z } from "zod";
import { isPlainObject } from "./isPlainObject";
import {
  registerJsonSchemaFragment,
  registerJsonSchemaView,
} from "./jsonSchema";
import {
  AUTH_CHALLENGE_HEX_LENGTH,
  base64Length,
  canonicalBase64Pattern,
  isAuthChallengeHexString,
  isCanonicalBase64OfLength,
  isSha256HexString,
  SHA256_HEX_LENGTH,
} from "./util/protocol";
import {
  CANONICAL_SIGNED_AT_PATTERN,
  isCanonicalSignedAt,
  SIGNED_AT_CONTRACT,
} from "./util/signedAt";
import { isUuidV4String, UUID_V4_PATTERN } from "./util/uuid";

const LOWERCASE_HEX_PATTERN = "^[0-9a-f]+$";
const UUID_PATTERN =
  "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-5][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$";

export const sha256HexStringSchema = registerJsonSchemaFragment(
  z.custom<string>(isSha256HexString),
  {
    maxLength: SHA256_HEX_LENGTH,
    minLength: SHA256_HEX_LENGTH,
    pattern: LOWERCASE_HEX_PATTERN,
    type: "string",
  },
);

export const authChallengeHexStringSchema = registerJsonSchemaFragment(
  z.custom<string>(isAuthChallengeHexString),
  {
    maxLength: AUTH_CHALLENGE_HEX_LENGTH,
    minLength: AUTH_CHALLENGE_HEX_LENGTH,
    pattern: LOWERCASE_HEX_PATTERN,
    type: "string",
  },
);

export const uuidV4StringSchema = registerJsonSchemaFragment(
  z.custom<string>(
    (value) => typeof value === "string" && isUuidV4String(value),
  ),
  {
    pattern: UUID_V4_PATTERN.source,
    type: "string",
  },
);

/** Accepts RFC 4122 UUID versions 1-5, matching the API route UUID contract. */
export const uuidStringSchema = registerJsonSchemaFragment(
  z.string().regex(new RegExp(UUID_PATTERN, "u")),
  {
    pattern: UUID_PATTERN,
    type: "string",
  },
);

/** Binary auth fields travel as canonical, padded base64 of a fixed length. */
export function fixedLengthBase64BytesSchema(bytes: number) {
  const length = base64Length(bytes);
  return registerJsonSchemaFragment(
    z.custom<string>((value) => isCanonicalBase64OfLength(value, bytes)),
    {
      maxLength: length,
      minLength: length,
      pattern: canonicalBase64Pattern(bytes),
      type: "string",
    },
  );
}

export const plainObjectSchema = registerJsonSchemaView(
  z.custom<Record<string, unknown>>(isPlainObject),
  z.looseObject({}),
);

export const positiveIntegerSchema = registerJsonSchemaFragment(
  z.number().positive().refine(Number.isInteger),
  {
    exclusiveMinimum: 0,
    maximum: Number.MAX_VALUE,
    type: "integer",
  },
);

export const nonNegativeIntegerSchema = registerJsonSchemaFragment(
  z.custom<number>(
    (value) =>
      typeof value === "number" && Number.isInteger(value) && value >= 0,
  ),
  {
    maximum: Number.MAX_VALUE,
    minimum: 0,
    type: "integer",
  },
);

export const safeNonNegativeIntegerSchema = registerJsonSchemaFragment(
  z.custom<number>(
    (value) =>
      typeof value === "number" && Number.isSafeInteger(value) && value >= 0,
  ),
  {
    maximum: Number.MAX_SAFE_INTEGER,
    minimum: 0,
    type: "integer",
  },
);

export const safeIntegerSchema = registerJsonSchemaFragment(
  z.custom<number>(
    (value) => typeof value === "number" && Number.isSafeInteger(value),
  ),
  {
    maximum: Number.MAX_SAFE_INTEGER,
    minimum: Number.MIN_SAFE_INTEGER,
    type: "integer",
  },
);

export function boundedPositiveIntegerSchema(maximum: number) {
  return integerRangeSchema(1, maximum);
}

/** An integer from zero to `maximum`, both included. */
export function boundedNonNegativeIntegerSchema(maximum: number) {
  return integerRangeSchema(0, maximum);
}

/** An integer from `minimum` to `maximum`, both included. */
export function integerRangeSchema(minimum: number, maximum: number) {
  return registerJsonSchemaFragment(
    z.custom<number>(
      (value) =>
        typeof value === "number" &&
        Number.isInteger(value) &&
        value >= minimum &&
        value <= maximum,
    ),
    { maximum, minimum, type: "integer" },
  );
}

export const requiredUnknownSchema = registerJsonSchemaView(
  z.custom<unknown>((value) => value !== undefined),
  z.unknown(),
);

export const nonEmptyStringSchema = z.string().min(1);

export function boundedStringSchema(maxLength: number) {
  return registerJsonSchemaFragment(
    z.custom<string>(
      (value) => typeof value === "string" && value.length <= maxLength,
    ),
    {
      maxLength,
      type: "string",
    },
  );
}

export function boundedNonEmptyStringSchema(maxLength: number) {
  return registerJsonSchemaFragment(
    z.custom<string>(
      (value) =>
        typeof value === "string" &&
        value.length > 0 &&
        value.length <= maxLength,
    ),
    {
      maxLength,
      minLength: 1,
      type: "string",
    },
  );
}

/**
 * For `refine` and `superRefine`: runs the check only on a value that has the right
 * shape so far. A plain check also runs on a value that was refused, and throws if it
 * reads what is not there.
 */
export const whenWellFormed = {
  when: ({ issues }: { readonly issues: ReadonlyArray<unknown> }) =>
    issues.length === 0,
};

/**
 * Validates array items without rebuilding the array. This preserves signed
 * input identity and the runtime contract's treatment of sparse array holes.
 */
export function arraySchema<ItemSchema extends z.ZodType>(
  itemSchema: ItemSchema,
  /** Optional item ceiling, reflected in the generated JSON Schema. */
  maxItems?: number,
) {
  const viewSchema = z.array(itemSchema);
  const runtimeSchema = registerJsonSchemaView(
    z.custom<z.output<ItemSchema>[]>(Array.isArray),
    viewSchema,
  ).superRefine((values, context) => {
    if (maxItems !== undefined && values.length > maxItems) {
      context.addIssue({
        code: "custom",
        continue: false,
        message: `array exceeds ${maxItems} items`,
      });
      // The cardinality error already makes the value invalid. Stop here so a
      // small request body containing a very large array cannot force us to
      // parse every item and allocate an issue for each one.
      return;
    }
    values.forEach((value, index) => {
      const result = itemSchema.safeParse(value);
      if (result.success) {
        return;
      }

      for (const issue of result.error.issues) {
        context.addIssue({ ...issue, path: [index, ...issue.path] });
      }
    });
  });

  if (maxItems === undefined) {
    return registerJsonSchemaView(runtimeSchema, viewSchema);
  }
  // The projector rejects checks on a registered view, so the advertised
  // ceiling is added to the view's projection instead — the generated OpenAPI
  // carries maxItems, and the runtime refinement above enforces it. The item
  // still projects lazily, so a named item schema stays a component reference.
  return registerJsonSchemaView(runtimeSchema, viewSchema, { maxItems });
}

/**
 * Validates a plain-object map's values without rebuilding it, like
 * arraySchema. Callers read entries with Object.entries or Object.hasOwn so a
 * wire key such as "__proto__" is only ever an own data property.
 */
export function plainRecordSchema<ValueSchema extends z.ZodType>(
  valueSchema: ValueSchema,
  options?: {
    readonly maxProperties?: number;
    readonly nonEmptyKeys?: boolean;
  },
) {
  const maxProperties = options?.maxProperties;
  const nonEmptyKeys = options?.nonEmptyKeys === true;
  const viewSchema = z.record(z.string(), valueSchema);
  const runtimeSchema = registerJsonSchemaView(
    z.custom<Record<string, z.output<ValueSchema>>>(isPlainObject),
    viewSchema,
  ).superRefine((value, context) => {
    const entries = Object.entries(value);
    if (maxProperties !== undefined && entries.length > maxProperties) {
      context.addIssue({
        code: "custom",
        continue: false,
        message: `record exceeds ${maxProperties} entries`,
      });
      return;
    }
    for (const [key, entry] of entries) {
      if (nonEmptyKeys && key.length === 0) {
        context.addIssue({
          code: "custom",
          message: "record keys must be non-empty",
          path: [key],
        });
      }
      const result = valueSchema.safeParse(entry);
      if (result.success) {
        continue;
      }
      for (const issue of result.error.issues) {
        context.addIssue({ ...issue, path: [key, ...issue.path] });
      }
    }
  });

  const keywords: z.core.JSONSchema.BaseSchema = {
    ...(maxProperties === undefined ? {} : { maxProperties }),
    ...(nonEmptyKeys
      ? { propertyNames: { minLength: 1, type: "string" } }
      : {}),
  };
  return Object.keys(keywords).length === 0
    ? registerJsonSchemaView(runtimeSchema, viewSchema)
    : registerJsonSchemaView(runtimeSchema, viewSchema, keywords);
}

export function nonEmptyArraySchema<ItemSchema extends z.ZodType>(
  itemSchema: ItemSchema,
) {
  return registerJsonSchemaView(
    arraySchema(itemSchema).refine((values) => values.length > 0),
    z.array(itemSchema).min(1),
  );
}

export function boundedNonEmptyArraySchema<ItemSchema extends z.ZodType>(
  itemSchema: ItemSchema,
  maxItems: number,
) {
  return registerJsonSchemaView(
    arraySchema(itemSchema, maxItems).refine((values) => values.length > 0),
    z.array(itemSchema),
    { maxItems, minItems: 1 },
  );
}

/**
 * Validates a shaped plain object without returning Zod's reconstructed
 * loose-object output. Extension keys, prototypes, and signed input identity
 * remain untouched. A separate structural view describes the JSON wire shape
 * for OpenAPI without changing the value returned by runtime validation.
 */
export function loosePlainObject<Shape extends z.ZodRawShape>(
  shape: Shape,
): z.ZodType<z.output<z.ZodObject<Shape>>, z.input<z.ZodObject<Shape>>>;
export function loosePlainObject(
  shape: z.ZodRawShape,
): z.ZodType<Record<string, unknown>> {
  const shapeSchema = z.looseObject(shape);

  const runtimeSchema = registerJsonSchemaView(
    z.custom<Record<string, unknown>>((value) => isPlainObject(value)),
    shapeSchema,
  ).superRefine((value, context) => {
    const result = shapeSchema.safeParse(value);
    if (result.success) {
      return;
    }

    for (const issue of result.error.issues) {
      context.addIssue({ ...issue });
    }
  });

  return registerJsonSchemaView(runtimeSchema, shapeSchema);
}

/** The type guard for what `schema` accepts. */
export function schemaGuard<Schema extends z.ZodType>(
  schema: Schema,
): (value: unknown) => value is z.infer<Schema> {
  return (value): value is z.infer<Schema> => schema.safeParse(value).success;
}

/** Refuses the value a refinement checks, naming where in it the fault is. */
export function reportIssue(
  context: z.RefinementCtx,
  message: string,
  ...path: (number | string)[]
): void {
  context.addIssue({ code: "custom", message, path });
}

/** One of `codes`, whatever its key. */
export function codeSchema<const Code extends string>(
  codes: Readonly<Record<string, Code>>,
): z.ZodLiteral<Code> {
  return z.literal(Object.values(codes));
}

/** The time in `field` that a signature covers, in its one signed form. */
export function signedTimeSchema(field: string) {
  return registerJsonSchemaFragment(
    z.string().refine(isCanonicalSignedAt, {
      message: `${field} must be ${SIGNED_AT_CONTRACT}`,
    }),
    { pattern: CANONICAL_SIGNED_AT_PATTERN.source, type: "string" },
  );
}
