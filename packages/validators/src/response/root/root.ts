import { z } from "zod";
import {
  arraySchema,
  boundedPositiveIntegerSchema,
  loosePlainObject,
  nonEmptyStringSchema,
  nonNegativeIntegerSchema,
  safeNonNegativeIntegerSchema,
  sha256HexStringSchema,
} from "../../schema";
import { OrganizationBillingStatusSchema } from "../billing/organizationBilling";

export const RootRosterSchema = loosePlainObject({
  disabledAt: z.string().nullable(),
  /** Whether the identity holds an open billable-seat assignment in the org. */
  holdsSeat: z.boolean(),
  joinedAt: z.string(),
  status: z.literal(["active", "disabled"]),
  /** When the member paused the org's sync to their devices; null while syncing. */
  syncPausedAt: z.string().nullable(),
});

/** Operator-facing view of one registered identity, from `GET /root/identities`. */
export const RootIdentitySummaryResponseSchema = loosePlainObject({
  createdAt: z.string(),
  defaultOrganizationId: nonEmptyStringSchema,
  /** When the user permanently deleted the account; null while it exists. */
  deletedAt: z.string().nullable(),
  isRoot: z.boolean(),
  lastActiveAt: z.string().nullable(),
  registrationSourceIpAddress: z.string().nullable(),
  signingKeyFingerprint: sha256HexStringSchema,
  /** When an operator suspended the account; null while in good standing. */
  suspendedAt: z.string().nullable(),
  userId: nonEmptyStringSchema,
});

export type RootIdentitySummaryResponse = z.infer<
  typeof RootIdentitySummaryResponseSchema
>;

export const RootIdentitiesResponseSchema = loosePlainObject({
  identities: arraySchema(RootIdentitySummaryResponseSchema),
  /** Opaque cursor for the next page; null when the listing is exhausted. */
  nextCursor: z.string().nullable(),
});

export type RootIdentitiesResponse = z.infer<
  typeof RootIdentitiesResponseSchema
>;

/** A live session of the inspected identity; no session is the operator's. */
export const RootIdentitySessionResponseSchema = loosePlainObject({
  createdAt: z.string(),
  id: sha256HexStringSchema,
  ipAddresses: arraySchema(nonEmptyStringSchema),
  lastActiveAt: z.string(),
  lastActiveIp: nonEmptyStringSchema.nullable(),
  signingKeyFingerprint: z.string(),
});

export type RootIdentitySessionResponse = z.infer<
  typeof RootIdentitySessionResponseSchema
>;

/**
 * The size of an identity's signed device chain, measured from its stored
 * states. The chain is append-only from version 1, so its length is the
 * head's version.
 */
export const RootIdentityDeviceChainResponseSchema = loosePlainObject({
  /** Devices the head state names. */
  activeDeviceCount: safeNonNegativeIntegerSchema,
  /**
   * Compact JSON bytes of every stored state, plus the head's key envelopes
   * and sealed keyring. It can undercount slightly when a string value holds
   * ", " or ": ".
   */
  byteLength: safeNonNegativeIntegerSchema,
  /** When the head state was stored. */
  headStoredAt: z.string(),
  /** The head state's key epoch. */
  keyEpoch: boundedPositiveIntegerSchema(Number.MAX_SAFE_INTEGER),
  /** The number of stored states. */
  length: boundedPositiveIntegerSchema(Number.MAX_SAFE_INTEGER),
  /** Devices the chain held and later removed. */
  removedDeviceCount: safeNonNegativeIntegerSchema,
});

export type RootIdentityDeviceChainResponse = z.infer<
  typeof RootIdentityDeviceChainResponseSchema
>;

export const RootIdentityDetailResponseSchema = loosePlainObject({
  /**
   * Null when the identity stores no chain state. Registration stores the
   * genesis state, so only an identity written some other way has none.
   */
  deviceChain: RootIdentityDeviceChainResponseSchema.nullable(),
  identity: RootIdentitySummaryResponseSchema,
  sessions: arraySchema(RootIdentitySessionResponseSchema),
});

export type RootIdentityDetailResponse = z.infer<
  typeof RootIdentityDetailResponseSchema
>;

/** The identity after a suspension was placed or lifted. */
export const RootIdentitySuspensionResponseSchema = loosePlainObject({
  identity: RootIdentitySummaryResponseSchema,
});

export type RootIdentitySuspensionResponse = z.infer<
  typeof RootIdentitySuspensionResponseSchema
>;

export const rootOrganizationBillingShape = {
  currentPeriodEndsAt: z.string().nullable(),
  disabledAt: z.string().nullable(),
  provider: z.string().nullable(),
  purgeAfter: z.string().nullable(),
  purgedAt: z.string().nullable(),
  seatCount: nonNegativeIntegerSchema,
  status: OrganizationBillingStatusSchema,
  trialEndsAt: z.string().nullable(),
};
export const RootIdentityOrganizationBillingResponseSchema = loosePlainObject(
  rootOrganizationBillingShape,
);

export type RootIdentityOrganizationBillingResponse = z.infer<
  typeof RootIdentityOrganizationBillingResponseSchema
>;

export const RootIdentityOrganizationResponseSchema = loosePlainObject({
  /** Null only when the organization has no billing row, which is unexpected. */
  billing: RootIdentityOrganizationBillingResponseSchema.nullable(),
  createdAt: z.string(),
  isDefaultOrganization: z.boolean(),
  organizationId: nonEmptyStringSchema,
  roster: RootRosterSchema,
});

export type RootIdentityOrganizationResponse = z.infer<
  typeof RootIdentityOrganizationResponseSchema
>;

export const RootIdentityOrganizationsResponseSchema = loosePlainObject({
  organizations: arraySchema(RootIdentityOrganizationResponseSchema),
});

export type RootIdentityOrganizationsResponse = z.infer<
  typeof RootIdentityOrganizationsResponseSchema
>;

export function isRootIdentitiesResponse(
  value: unknown,
): value is RootIdentitiesResponse {
  return RootIdentitiesResponseSchema.safeParse(value).success;
}

export function isRootIdentityDetailResponse(
  value: unknown,
): value is RootIdentityDetailResponse {
  return RootIdentityDetailResponseSchema.safeParse(value).success;
}

export function isRootIdentitySuspensionResponse(
  value: unknown,
): value is RootIdentitySuspensionResponse {
  return RootIdentitySuspensionResponseSchema.safeParse(value).success;
}

export function isRootIdentityOrganizationsResponse(
  value: unknown,
): value is RootIdentityOrganizationsResponse {
  return RootIdentityOrganizationsResponseSchema.safeParse(value).success;
}
