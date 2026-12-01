import {
  KeyingVerificationError,
  type ReferencedPrincipalHead,
  type VerifiedPrincipalPolicySelection,
} from "@tearleads/crypto";
import { assertProjectionVerificationCurrent } from "../../../data/keyingProjectionVerification/types";
import { KeyingCheckpointRepository } from "../../../data/persistence/keyingCheckpoints/keyingCheckpointRepository";
import { assertSelectedPolicyCommitments } from "../../../data/principalContracts/principalIdentityCommitments";
import { PrincipalHistoryEvidenceUnavailableError } from "../historyRecovery/principalHistoryRecoveryReferences";
import type {
  PublicPrincipalHistoryOptions,
  RecoveredPublicPrincipalHistory,
} from "./publicPrincipalHistoryTypes";
import { recoverPublicPrincipalHistory } from "./recoverPublicPrincipalHistory";
import { selectPublicPrincipalHistory } from "./selectPublicPrincipalHistory";

export type PublicPrincipalReplayState =
  | { readonly status: "idle" }
  | {
      readonly promise: Promise<RecoveredPublicPrincipalHistory>;
      readonly status: "replaying";
    }
  | { readonly status: "replayed" };

export interface PublicProjectionPrincipal {
  readonly options: PublicPrincipalHistoryOptions;
  readonly references: readonly ReferencedPrincipalHead[];
  recovered: RecoveredPublicPrincipalHistory;
  replay: PublicPrincipalReplayState;
}

/** The source head and every citation remain bound independently of a newer prefix. */
export async function selectPublicProjectionPrincipal(
  principal: PublicProjectionPrincipal,
  references: readonly ReferencedPrincipalHead[] = principal.references,
) {
  const { options } = principal;
  const current = () => !options.signal?.aborted && options.stillCurrent();
  assertProjectionVerificationCurrent(current);
  const checkpoint = await new KeyingCheckpointRepository(
    options.execSql,
  ).loadPrincipalPolicyCheckpoint(
    options.source.head.principalType,
    options.source.head.principalId,
  );
  let policies: Awaited<ReturnType<typeof selectPublicPrincipalHistory>>;
  try {
    policies = await selectPublicPrincipalHistory({
      execSql: options.execSql,
      recovered: principal.recovered,
      references: [options.source.head, ...references],
      checkpoint,
      deferCheckpointCheck: options.historicalProof,
      includeGenesis: options.source.head.principalType === "organization",
      stillCurrent: current,
    });
  } catch (error) {
    if (!(error instanceof PrincipalHistoryEvidenceUnavailableError))
      throw error;
    if (options.offline || principal.replay.status === "replayed") {
      throw error.verificationError;
    }
    if (principal.replay.status === "idle") {
      const promise = recoverPublicPrincipalHistory({
        ...options,
        replay: true,
      }).then(
        (recovered) => {
          principal.recovered = recovered;
          principal.replay = { status: "replayed" };
          return recovered;
        },
        (replayError: unknown) => {
          principal.replay = { status: "idle" };
          throw replayError;
        },
      );
      principal.replay = { promise, status: "replaying" };
    }
    await principal.replay.promise;
    return selectPublicProjectionPrincipal(principal, references);
  }
  await assertSelectedPolicyCommitments(
    policies,
    options.resolveTrustedUserIdentity,
    () => assertProjectionVerificationCurrent(current),
  );
  assertProjectionVerificationCurrent(current);
  return policies;
}

/**
 * Recovers a principal and selects its citations once, returning that
 * selection with it. The selection was compared with the durable pin read
 * just before it; a caller that returns policies selects again.
 */
export async function recoverSelectedPublicProjectionPrincipal(
  options: PublicPrincipalHistoryOptions,
  references: readonly ReferencedPrincipalHead[],
): Promise<{
  readonly principal: PublicProjectionPrincipal;
  readonly policies: VerifiedPrincipalPolicySelection[];
}> {
  const selected = references.filter(
    (head) =>
      head.principalType === options.source.head.principalType &&
      head.principalId === options.source.head.principalId,
  );
  if (selected.some((head) => head.version > options.source.head.version))
    rejectPublicProjection("citation exceeds its supplied source head");
  const principal: PublicProjectionPrincipal = {
    options,
    references: structuredClone(selected),
    recovered: await recoverPublicPrincipalHistory(options),
    replay: { status: "idle" },
  };
  const policies = await selectPublicProjectionPrincipal(principal);
  return { principal, policies };
}

export async function recoverPublicProjectionPrincipal(
  options: PublicPrincipalHistoryOptions,
  references: readonly ReferencedPrincipalHead[],
): Promise<PublicProjectionPrincipal> {
  const { principal } = await recoverSelectedPublicProjectionPrincipal(
    options,
    references,
  );
  return principal;
}

export function rejectPublicProjection(message: string): never {
  throw new KeyingVerificationError(
    "object_mismatch",
    `Public projection history: ${message}`,
  );
}
