import type { z } from "zod";
import {
  loosePlainObject,
  nonEmptyStringSchema,
  plainObjectSchema,
  requiredUnknownSchema,
  schemaGuard,
} from "../schema";

export const AccessManifestBundleWireSchema = loosePlainObject({
  event: plainObjectSchema,
  manifest: plainObjectSchema,
  manifestHash: nonEmptyStringSchema,
  state: plainObjectSchema,
});

export type AccessManifestBundleWire = z.infer<
  typeof AccessManifestBundleWireSchema
>;

export const AccessEventBundleWireResponseSchema = loosePlainObject({
  body: requiredUnknownSchema,
  event: plainObjectSchema,
  eventHash: nonEmptyStringSchema,
});

export type AccessEventBundleWireResponse = z.infer<
  typeof AccessEventBundleWireResponseSchema
>;

export const AccessManifestBundleWireResponseSchema = loosePlainObject({
  event: AccessEventBundleWireResponseSchema,
  manifest: plainObjectSchema,
  manifestHash: nonEmptyStringSchema,
  state: plainObjectSchema,
});

export type AccessManifestBundleWireResponse = z.infer<
  typeof AccessManifestBundleWireResponseSchema
>;

export const isAccessEventBundleWireResponse = schemaGuard(
  AccessEventBundleWireResponseSchema,
);

export const isAccessManifestBundleWire = schemaGuard(
  AccessManifestBundleWireSchema,
);

export function isAccessManifestBundleWireArray(
  value: unknown,
): value is AccessManifestBundleWire[] {
  return Array.isArray(value) && value.every(isAccessManifestBundleWire);
}

export function isOptionalAccessManifestBundleWireArray(
  value: unknown,
): value is AccessManifestBundleWire[] | undefined {
  return value === undefined || isAccessManifestBundleWireArray(value);
}

export const isAccessManifestBundleWireResponse = schemaGuard(
  AccessManifestBundleWireResponseSchema,
);
