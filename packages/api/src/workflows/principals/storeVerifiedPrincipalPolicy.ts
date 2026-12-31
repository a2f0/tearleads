import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import { groups } from "@tearleads/api-shared/schema";
import type { VerifiedPrincipalPolicyCurrent } from "@tearleads/crypto";
import { eq } from "drizzle-orm";
import { listPrincipalMemberEnvelopesForState } from "../../access/read/principalMemberEnvelopes";
import { getCurrentPrincipalState } from "../../access/read/principalStateStore";
import { lockUserDeviceChainsShared } from "../../access/read/userDeviceHeads";
import { replaceCurrentPrincipalMemberEnvelopesInTransaction } from "../../access/write/principalMemberEnvelopes";
import {
  type PrincipalStateBundleInput,
  type StoredPrincipalState,
  type StoreVerifiedPrincipalStateOptions,
  storeVerifiedPrincipalStateInTransaction,
} from "../../access/write/principalStateStore";
import {
  enqueuePrincipalPolicyTransparencyLeaf,
  resolveActiveTransparencyLogId,
} from "../transparency/activeLog";
import { getVerifiedPrincipalHistory } from "./history/getVerifiedPrincipalHistory";
import { withPrincipalHistorySuccessorStep } from "./history/principalHistoryExecution";
import { assertPrincipalIdentityBundles } from "./principalIdentityBundles";
import { storeVerifiedPrincipalDirectoryBindings } from "./projection/storeVerifiedPrincipalDirectoryBindings";
import {
  getVerifiedPrincipalPolicyForStateWithExecutor,
  verifyStoredPrincipalPolicyForStateWithExecutor,
} from "./reads/getCurrentPrincipalPolicy";

async function verifyStrictAdminsAuthority(
  tx: DatabaseTransaction,
  state: StoredPrincipalState,
): Promise<void> {
  // Only the history is verified; the current artifacts are not read.
  await getVerifiedPrincipalHistory(tx, state, [], "authority");
}

async function enqueuePrincipalPolicyIfAdvanced(
  tx: DatabaseTransaction,
  previous: StoredPrincipalState | null,
  state: StoredPrincipalState,
): Promise<void> {
  if (
    resolveActiveTransparencyLogId() === null ||
    (previous !== null && previous.version >= state.version)
  ) {
    return;
  }
  let organizationId = state.principalId;
  if (state.principalType === "group") {
    const [groupRow] = await tx
      .select({ organizationId: groups.organizationId })
      .from(groups)
      .where(eq(groups.id, state.principalId))
      .limit(1);
    if (!groupRow || groupRow.organizationId === null) {
      throw new Error(
        `Missing owning organization for group '${state.principalId}'`,
      );
    }
    organizationId = groupRow.organizationId;
  }
  await enqueuePrincipalPolicyTransparencyLeaf(tx, { organizationId, state });
}

/**
 * Persist all artifacts, verify the stored state against authenticated history,
 * and bind current payload/envelopes before the caller can commit. Progress is
 * buffered until the outer transaction commits, then published by autocommit.
 * Rolled-back or unmanaged transactions never publish new hints. Restored
 * prefixes still recheck their final row.
 *
 * A reserved Admins state is also verified as a strict Admins authority, the
 * check every principal it governs repeats, so that progress publishes with
 * the policy progress instead of a later governed write yielding a 202 to
 * prepare it. As with policy, the committed predecessor is verified first, so
 * a missing prefix prepares that committed head, and the stored head then
 * uses its one-entry successor allowance.
 */
export async function storeVerifiedPrincipalPolicyInTransaction(
  input: PrincipalStateBundleInput,
  tx: DatabaseTransaction,
  options: StoreVerifiedPrincipalStateOptions & {
    readonly identityTrustDomain: string;
    /** Receives the policy verified from stored rows before commit. */
    readonly onVerified?: (policy: VerifiedPrincipalPolicyCurrent) => void;
    /** The state is its organization's reserved Admins group. */
    readonly reservedAdmins?: boolean;
  },
): Promise<StoredPrincipalState> {
  const previous = await getCurrentPrincipalState(
    input.state.principalType,
    input.state.principalId,
    tx,
  );
  let cachedCarriedOver:
    | ReadonlyMap<
        string,
        Awaited<ReturnType<typeof listPrincipalMemberEnvelopesForState>>[number]
      >
    | undefined;
  const loadCarriedOverEnvelopes =
    previous && previous.keyEpoch === input.state.keyEpoch
      ? async () => {
          if (!cachedCarriedOver) {
            const previousEnvelopes =
              await listPrincipalMemberEnvelopesForState(
                previous.principalType,
                previous.principalId,
                previous.stateHash,
                tx,
              );
            cachedCarriedOver = new Map(
              previousEnvelopes.map((envelope) => [envelope.userId, envelope]),
            );
          }
          return cachedCarriedOver;
        }
      : undefined;
  await lockUserDeviceChainsShared(tx, [
    ...input.projection.map((member) => member.userId),
    input.state.signerUserId,
  ]);
  await assertPrincipalIdentityBundles({
    ...input,
    executor: tx,
    identityTrustDomain: options.identityTrustDomain,
    loadCarriedOverEnvelopes,
  });
  if (previous) {
    await getVerifiedPrincipalPolicyForStateWithExecutor(tx, previous);
    if (options.reservedAdmins === true)
      await verifyStrictAdminsAuthority(tx, previous);
  }
  const stored = await storeVerifiedPrincipalStateInTransaction(
    input,
    tx,
    options,
  );
  const { state } = stored;
  await replaceCurrentPrincipalMemberEnvelopesInTransaction(
    {
      principalType: state.principalType,
      principalId: state.principalId,
      stateHash: state.stateHash,
      envelopes: input.memberEnvelopes,
    },
    tx,
    stored,
    loadCarriedOverEnvelopes,
  );
  let verifiedPolicy: VerifiedPrincipalPolicyCurrent | undefined;
  await withPrincipalHistorySuccessorStep(state, async () => {
    verifiedPolicy = await verifyStoredPrincipalPolicyForStateWithExecutor(
      tx,
      state,
    );
    if (options.reservedAdmins === true)
      await verifyStrictAdminsAuthority(tx, state);
  });
  if (!verifiedPolicy) {
    throw new Error("Expected verified principal policy after storage");
  }

  await storeVerifiedPrincipalDirectoryBindings({
    executor: tx,
    state,
    ciphertext: input.encryptedPayload.ciphertext,
  });
  await enqueuePrincipalPolicyIfAdvanced(tx, previous, state);
  options.onVerified?.(verifiedPolicy);
  return state;
}
