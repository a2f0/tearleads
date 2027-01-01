import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import { principalMembershipProjection } from "@tearleads/api-shared/schema";
import type { ManagedRecipientPrincipalType } from "@tearleads/crypto";
import {
  principalProjectionMemberSelect,
  principalStateKeyWhere,
  type StoredPrincipalProjectionMember,
  toStoredProjectionMember,
} from "./principalStateRecords";

export async function listProjectionMembersForState(
  principalType: ManagedRecipientPrincipalType,
  principalId: string,
  stateHash: string,
  executor: DatabaseSession,
): Promise<StoredPrincipalProjectionMember[]> {
  const rows = await executor
    .select(principalProjectionMemberSelect)
    .from(principalMembershipProjection)
    .where(
      principalStateKeyWhere(
        principalMembershipProjection,
        principalType,
        principalId,
        stateHash,
      ),
    )
    .orderBy(principalMembershipProjection.userId);
  return rows.map(toStoredProjectionMember);
}
