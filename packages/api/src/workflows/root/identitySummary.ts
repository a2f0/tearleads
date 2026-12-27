import { users } from "@tearleads/api-shared/schema";
import { holdsRootSql } from "./operatorOrganization";

/** Operator-facing view of one registered identity. Dates are ISO strings. */
export interface RootIdentitySummary {
  readonly createdAt: string;
  readonly defaultOrganizationId: string;
  readonly deletedAt: string | null;
  /** Whether the identity administers the operator organization. */
  readonly isRoot: boolean;
  readonly lastActiveAt: string | null;
  readonly registrationSourceIpAddress: string | null;
  readonly signingKeyFingerprint: string;
  readonly suspendedAt: string | null;
  readonly userId: string;
}

export const rootIdentitySelection = {
  createdAt: users.createdAt,
  defaultOrganizationId: users.defaultOrganizationId,
  deletedAt: users.deletedAt,
  isRoot: holdsRootSql(users.id),
  lastActiveAt: users.lastActiveAt,
  registrationSourceIpAddress: users.registrationSourceIpAddress,
  signingKeyFingerprint: users.fingerprint,
  suspendedAt: users.suspendedAt,
  userId: users.id,
} as const;

interface RootIdentityRow {
  readonly createdAt: Date;
  readonly defaultOrganizationId: string;
  readonly deletedAt: Date | null;
  readonly isRoot: boolean;
  readonly lastActiveAt: Date | null;
  readonly registrationSourceIpAddress: string | null;
  readonly signingKeyFingerprint: string;
  readonly suspendedAt: Date | null;
  readonly userId: string;
}

export function toRootIdentitySummary(
  row: RootIdentityRow,
): RootIdentitySummary {
  return {
    createdAt: row.createdAt.toISOString(),
    defaultOrganizationId: row.defaultOrganizationId,
    deletedAt: row.deletedAt?.toISOString() ?? null,
    isRoot: row.isRoot,
    lastActiveAt: row.lastActiveAt?.toISOString() ?? null,
    registrationSourceIpAddress: row.registrationSourceIpAddress,
    signingKeyFingerprint: row.signingKeyFingerprint,
    suspendedAt: row.suspendedAt?.toISOString() ?? null,
    userId: row.userId,
  };
}
