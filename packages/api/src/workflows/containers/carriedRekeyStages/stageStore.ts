import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { carriedRekeyStageEntries } from "@tearleads/api-shared/schema";
import { asc, eq } from "drizzle-orm";
import { requireStageOrganizationAccess } from "../../organizations/stageAccess";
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
  return requireStageOrganizationAccess(
    executor,
    input,
    (message, status) => new CarriedRekeyStageError(message, status),
  );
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
