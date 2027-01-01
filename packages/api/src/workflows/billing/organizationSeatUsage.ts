import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { listOpenOrganizationSeatAssignments } from "./billingQueries";

interface OrganizationBillingSeatUsage {
  readonly assignedSeatCount: number;
  readonly assignedUserIds: readonly string[];
  readonly currentUserHasSyncSeat: boolean;
}

export async function loadOrganizationBillingSeatUsage(input: {
  readonly executor: DatabaseSession;
  readonly organizationId: string;
  readonly sessionUserId: string;
}): Promise<OrganizationBillingSeatUsage> {
  const assignments = await listOpenOrganizationSeatAssignments(
    input.executor,
    input.organizationId,
  );
  const assignedUserIds = assignments.map(({ userId }) => userId);
  return {
    assignedSeatCount: assignedUserIds.length,
    assignedUserIds,
    currentUserHasSyncSeat: assignedUserIds.includes(input.sessionUserId),
  };
}
