import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { carriedRekeyStageEntries } from "@tearleads/api-shared/schema";
import { asc, eq } from "drizzle-orm";
import {
  assertOrganizationCanSync,
  assertOrganizationSyncEndpointAvailable,
  OrganizationSyncDisabledError,
} from "../../billing/organizationSyncEligibility";
import { requireDirectOrganizationAccess } from "../../organizations/access";
import { OrganizationManagerError } from "../../organizations/errors";
import { CarriedRekeyStageError } from "./errors";
import type { StagedCarriedRekeyEntryMetadata } from "./staleness";

export async function assertStageOrganizationAccess(
  executor: DatabaseSession,
  input: {
    readonly organizationId: string;
    readonly requireAdmin: boolean;
    readonly userId: string;
  },
): Promise<void> {
  try {
    await requireDirectOrganizationAccess({
      executor,
      organizationId: input.organizationId,
      requireAdmin: input.requireAdmin,
      userId: input.userId,
    });
    await assertOrganizationSyncEndpointAvailable(
      executor,
      input.organizationId,
    );
  } catch (cause) {
    if (cause instanceof OrganizationManagerError && cause.status === 404) {
      throw new CarriedRekeyStageError("Organization access denied", 403);
    }
    if (
      cause instanceof OrganizationManagerError &&
      (cause.status === 403 || cause.status === 409)
    ) {
      throw new CarriedRekeyStageError(cause.message, cause.status);
    }
    if (cause instanceof OrganizationSyncDisabledError) {
      throw new CarriedRekeyStageError("Organization is being purged", 409);
    }
    throw cause;
  }
  await assertOrganizationCanSync(executor, input.organizationId, input.userId);
}

export async function loadStageEntryMetadata(
  executor: DatabaseSession,
  stageId: string,
): Promise<StagedCarriedRekeyEntryMetadata[]> {
  return executor
    .select({
      containerId: carriedRekeyStageEntries.containerId,
      expectedKeyEpochId: carriedRekeyStageEntries.expectedKeyEpochId,
      expectedManifestHash: carriedRekeyStageEntries.expectedManifestHash,
      expectedParentContainerId:
        carriedRekeyStageEntries.expectedParentContainerId,
      expectedParentKeyEpochId:
        carriedRekeyStageEntries.expectedParentKeyEpochId,
      expectedParentManifestHash:
        carriedRekeyStageEntries.expectedParentManifestHash,
      expectedPreviousManifestHash:
        carriedRekeyStageEntries.expectedPreviousManifestHash,
      referencedDeviceHeads: carriedRekeyStageEntries.referencedDeviceHeads,
      referencedPolicyRefs: carriedRekeyStageEntries.referencedPolicyRefs,
      seqIndex: carriedRekeyStageEntries.seqIndex,
    })
    .from(carriedRekeyStageEntries)
    .where(eq(carriedRekeyStageEntries.stageId, stageId))
    .orderBy(asc(carriedRekeyStageEntries.seqIndex));
}
