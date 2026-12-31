import { expect, test } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import invariant from "invariant";
import { registerOrganization } from "../../../test/helpers/organizationPurge";
import { getCurrentPrincipalState } from "../read/principalStateStore";
import type { StoredPrincipalState } from "../shared/internal/principals/principalStateRecords";
import {
  memoizedCurrentPrincipalState,
  noteInsertedPrincipalState,
  notePrincipalMutationLocked,
  rememberCurrentPrincipalState,
} from "../shared/internal/principals/principalTransactionMemo";

// The memo's own rule for an inserted state, apart from the store that calls
// it: the store's chain validation refuses these shapes before it inserts,
// so only a direct call reaches the branches that decline to keep a row.
test("an inserted state is kept only as the direct successor of the state read under the lock", async () => {
  const organizationId = await registerOrganization();
  const current = await getCurrentPrincipalState(
    "organization",
    organizationId,
    db,
  );
  invariant(current, "expected organization state");
  const groupId = crypto.randomUUID();
  const successor = (
    version: number,
    prevStateHash: string | null,
  ): StoredPrincipalState => ({
    ...current,
    prevStateHash,
    stateHash: `inserted-${version}`,
    version,
  });
  const firstGroupState = (
    version: number,
    prevStateHash: string | null,
  ): StoredPrincipalState => ({
    ...successor(version, prevStateHash),
    principalId: groupId,
    principalType: "group",
  });

  await db.transaction(async (tx) => {
    const insertOrganizationState = (inserted: StoredPrincipalState) => {
      noteInsertedPrincipalState(tx, "organization", organizationId, inserted);
      return memoizedCurrentPrincipalState(tx, "organization", organizationId);
    };
    const keepCurrent = () =>
      rememberCurrentPrincipalState(
        tx,
        "organization",
        organizationId,
        current,
      );
    notePrincipalMutationLocked(tx, "organization", organizationId);

    // No read under the lock: nothing says what the inserted row succeeds.
    expect(
      insertOrganizationState(
        successor(current.version + 1, current.stateHash),
      ),
    ).toBeUndefined();

    // A version gap above the kept state: the kept state goes, none replaces it.
    keepCurrent();
    expect(
      insertOrganizationState(
        successor(current.version + 2, current.stateHash),
      ),
    ).toBeUndefined();

    // The next version, but of another predecessor.
    keepCurrent();
    expect(
      insertOrganizationState(successor(current.version + 1, "another-state")),
    ).toBeUndefined();

    // The direct successor is kept.
    keepCurrent();
    const next = successor(current.version + 1, current.stateHash);
    expect(insertOrganizationState(next)).toEqual(next);

    // Where none was stored, only a first version with no predecessor is.
    const insertGroupState = (inserted: StoredPrincipalState) => {
      rememberCurrentPrincipalState(tx, "group", groupId, null);
      noteInsertedPrincipalState(tx, "group", groupId, inserted);
      return memoizedCurrentPrincipalState(tx, "group", groupId);
    };
    notePrincipalMutationLocked(tx, "group", groupId);
    expect(insertGroupState(firstGroupState(2, null))).toBeUndefined();
    expect(
      insertGroupState(firstGroupState(1, current.stateHash)),
    ).toBeUndefined();
    const first = firstGroupState(1, null);
    expect(insertGroupState(first)).toEqual(first);
  });
});
