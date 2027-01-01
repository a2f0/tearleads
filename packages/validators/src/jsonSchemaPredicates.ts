import { z } from "zod";

const nativeMinLengthWhen = Reflect.get(z.minLength(0)._zod.def, "when");
const nativeMinLengthWhenSource =
  typeof nativeMinLengthWhen === "function"
    ? Function.prototype.toString.call(nativeMinLengthWhen)
    : undefined;

export function needsJsonSchemaView(schema: z.core.$ZodType): boolean {
  const definition = schema._zod.def;
  return (
    definition.type === "custom" ||
    (definition.type === "string" &&
      Reflect.get(definition, "format") !== undefined) ||
    hasCheckRequiringView(schema)
  );
}

export function hasCustomRefinement(schema: z.core.$ZodType): boolean {
  return (
    schema._zod.def.checks?.some(
      (check) => check._zod.def.check === "custom",
    ) ?? false
  );
}

export function hasValueOverwrite(schema: z.core.$ZodType): boolean {
  return (
    schema._zod.def.checks?.some(
      (check) => check._zod.def.check === "overwrite",
    ) ?? false
  );
}

export function hasCheckRequiringView(schema: z.core.$ZodType): boolean {
  return (
    schema._zod.def.checks?.some(
      (check) => !isNativelyProjectedCheck(check._zod.def),
    ) ?? false
  );
}

function isNativelyProjectedCheck(definition: z.core.$ZodCheckDef): boolean {
  const when = Reflect.get(definition, "when");
  if (definition.check === "greater_than") {
    const value = Reflect.get(definition, "value");
    return (
      when === undefined && typeof value === "number" && Number.isFinite(value)
    );
  }
  if (definition.check !== "min_length") {
    return false;
  }

  const minimum = Reflect.get(definition, "minimum");
  return (
    Number.isInteger(minimum) &&
    minimum >= 0 &&
    (when === undefined ||
      (typeof when === "function" &&
        Function.prototype.toString.call(when) === nativeMinLengthWhenSource))
  );
}

export function isJsonLiteral(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function isReflectable(value: unknown): value is object {
  return (
    (typeof value === "object" && value !== null) || typeof value === "function"
  );
}

export function isZodSchema(value: unknown): value is z.core.$ZodType {
  if (!isReflectable(value)) {
    return false;
  }

  const internals = Reflect.get(value, "_zod");
  if (!isReflectable(internals)) {
    return false;
  }

  const definition = Reflect.get(internals, "def");
  return (
    isReflectable(definition) &&
    typeof Reflect.get(definition, "type") === "string"
  );
}
