import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  assertOrganizationCanSync,
  assertOrganizationSyncEndpointAvailable,
  OrganizationSyncDisabledError,
} from "../billing/organizationSyncEligibility";
import { requireDirectOrganizationAccess } from "./access";
import { OrganizationManagerError } from "./errors";

/**
 * Shared organization access and sync-eligibility guard for uncommitted
 * multi-request stages (multipart blob stages and carried-rekey stages).
 */
export async function requireStageOrganizationAccess(
  executor: DatabaseSession,
  input: {
    readonly organizationId: string;
    readonly requireAdmin?: boolean | undefined;
    readonly userId: string;
  },
  error: (message: string, status: 403 | 409) => Error,
): Promise<void> {
  try {
    await requireDirectOrganizationAccess({
      executor,
      organizationId: input.organizationId,
      ...(input.requireAdmin ? { requireAdmin: true } : {}),
      userId: input.userId,
    });
    await assertOrganizationSyncEndpointAvailable(
      executor,
      input.organizationId,
    );
  } catch (cause) {
    if (cause instanceof OrganizationManagerError && cause.status === 404) {
      throw error("Organization access denied", 403);
    }
    if (
      cause instanceof OrganizationManagerError &&
      (cause.status === 403 || cause.status === 409)
    ) {
      throw error(cause.message, cause.status);
    }
    if (cause instanceof OrganizationSyncDisabledError) {
      throw error("Organization is being purged", 409);
    }
    throw cause;
  }
  await assertOrganizationCanSync(executor, input.organizationId, input.userId);
}
