import type { ContainerMutationRequest } from "@tearleads/validators/request";
import {
  CONTAINER_MUTATION_ERROR_CODES,
  type ContainerRotationResponse,
} from "@tearleads/validators/response";
import {
  ContainerCarriedRekeyLimitError,
  ContainerPathTooDeepError,
} from "../../../data/containers/shared/containerPathLimits";
import {
  acknowledgeContainerMutation,
  acknowledgeContainerMutationBatch,
} from "../../../data/containers/shared/mutationAcknowledgement";
import {
  isContainerCarriedRekeyLimitFailure,
  isContainerPathTooDeepFailure,
} from "../../../data/containers/shared/mutationFailures";
import type { ContainerReciteApi } from "../../../data/containers/shared/reciteApi";
import type {
  ContainerMutationAuthor,
  ContainerRotationResult,
  MaterializedContainerRekeyPlan,
} from "../../../data/containers/shared/types";
import { rememberVerifiedContainerHeads } from "../../../data/keyingProjectionVerification/checkpoints/heldContainerHeads";
import type { PrincipalPolicyCheckpointEvidence } from "../../../data/principalContracts/principalPolicyEvidence";
import type { SecurityIncidentReporter } from "../../../data/shared/securityIncidents";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { scheduleHeldDescendantRecitations } from "./recite";
import {
  type CarriedRekeyPlanningInput,
  planCarriedDescendantRekeys,
  type SpeculativePath,
} from "./rekey/carriedDescendantRekeys";

/**
 * Supplied by mutations that mint a new key epoch (rekey, revoke, move). The
 * server refuses one that would strand a level above a directly granted
 * container, and names the descendant rekeys it must carry instead (#2340).
 */
export interface CarriedRekeys {
  readonly planning: CarriedRekeyPlanningInput;
  /** The rotated container's own path once the rotation is accepted. */
  readonly rotated: () => Promise<SpeculativePath>;
}

/** A mutation with no status-bearing variant: a share mints nothing to carry. */
export async function submitPlainContainerMutation(
  plain: () => Promise<ContainerRotationResponse | null>,
): Promise<ContainerRotationResult> {
  const data = await plain();
  return data ? { data, ok: true } : { ok: false, status: null };
}

/**
 * Adapt a rotation endpoint pair to one status-bearing call. An adapter with
 * only the plain method still rotates; it just cannot learn what to carry, so a
 * rotation that needs descendants fails as any other refusal does.
 */
export async function submitContainerRotation(input: {
  plain: () => Promise<ContainerRotationResponse | null>;
  result: (() => Promise<ContainerRotationResult>) | undefined;
}): Promise<ContainerRotationResult> {
  return input.result
    ? input.result()
    : submitPlainContainerMutation(input.plain);
}

/**
 * Submit a rotation; if the server refuses it for stranding a level above a
 * directly granted container, sign the descendant rekeys it names and resubmit
 * once with them carried. The refused attempt rolled back whole, so the signed
 * rotation still extends the current head and only the descendants need
 * signing. A second refusal means the tree moved underneath, and the caller's
 * own retry starts from a fresh projection.
 */
export async function submitRotationCarryingDescendants(input: {
  carriedRekeys?: CarriedRekeys | undefined;
  stillCurrent?: (() => boolean) | undefined;
  submit: (
    carried: readonly ContainerMutationRequest[],
  ) => Promise<ContainerRotationResult>;
}): Promise<{
  carriedPlans: MaterializedContainerRekeyPlan[];
  result: ContainerRotationResult;
}> {
  const result = await input.submit([]);
  if (
    result.ok ||
    result.code !== CONTAINER_MUTATION_ERROR_CODES.descendantRekeysRequired ||
    !result.requiredContainerIds?.length ||
    !input.carriedRekeys
  ) {
    return { carriedPlans: [], result: reportTerminalRefusal(result) };
  }
  // Answerable, so not an error: callers submit with `reportErrors: false` and
  // only the refusal that ends the attempt is surfaced.
  const carriedPlans = await planCarriedDescendantRekeys({
    ...input.carriedRekeys.planning,
    requiredContainerIds: result.requiredContainerIds,
    rotated: [await input.carriedRekeys.rotated()],
  });
  // Superseded mid-flight: hand back the refusal unreported, since the caller
  // discards it and the generation that owned this attempt is gone.
  if (input.stillCurrent?.() === false) return { carriedPlans: [], result };
  return {
    carriedPlans,
    result: reportTerminalRefusal(
      await input.submit(carriedPlans.map(({ plan }) => plan.request)),
    ),
  };
}

function reportTerminalRefusal(
  result: ContainerRotationResult,
): ContainerRotationResult {
  if (!result.ok) result.report?.();
  return result;
}

/**
 * Submit and acknowledge remote share/rekey/revoke/move plans before scheduling
 * opportunistic descendant re-citations. Create separately handles its lost
 * response conflict; group share caches the rotated policy after this tail.
 */
export async function submitAcknowledgedContainerMutation<
  TPlan extends Parameters<typeof acknowledgeContainerMutation>[0]["plan"],
>(input: {
  apiClient: ContainerReciteApi;
  author: ContainerMutationAuthor;
  /** Present exactly when the plan minted a new key epoch. */
  carriedRekeys?: CarriedRekeys | undefined;
  containerKey: Uint8Array;
  execSql: ExecSql;
  plan: TPlan;
  recitationPolicies: readonly PrincipalPolicyCheckpointEvidence[];
  /**
   * Called once the server has accepted the mutation, before this device
   * acknowledges it, so a caller can tell an accepted mutation it failed to
   * settle from one that never committed.
   */
  onAccepted?: (() => void) | undefined;
  /** Called when the mutation fails terminally so callers can classify it. */
  onFailure?:
    | ((failure: {
        readonly code?: string | undefined;
        readonly message: string;
        readonly status: number | null;
      }) => void)
    | undefined;
  /** Session lifetime for best-effort work after durable acknowledgement. */
  recitationStillCurrent?: (() => boolean) | undefined;
  reportSecurityIncident: SecurityIncidentReporter;
  stillCurrent?: (() => boolean) | undefined;
  submit: (
    carried: readonly ContainerMutationRequest[],
  ) => Promise<ContainerRotationResult>;
}): Promise<{
  containerKey: Uint8Array;
  plan: TPlan;
  response: ContainerRotationResponse;
} | null> {
  if (input.stillCurrent?.() === false) return null;
  const submitted = await submitRotationCarryingDescendants(input);
  if (!submitted.result.ok) {
    // Final structural refusals: a queued move must not replay them.
    if (isContainerPathTooDeepFailure(submitted.result))
      throw new ContainerPathTooDeepError();
    if (isContainerCarriedRekeyLimitFailure(submitted.result))
      throw new ContainerCarriedRekeyLimitError();
    if (input.stillCurrent?.() !== false) {
      input.onFailure?.({
        code: submitted.result.code,
        message: submitted.result.message ?? "Container mutation was rejected",
        status: submitted.result.status,
      });
    }
    return null;
  }
  input.onAccepted?.();
  const { carriedPlans } = submitted;
  const response = submitted.result.data;

  const acknowledged =
    carriedPlans.length === 0
      ? await acknowledgeContainerMutation({
          execSql: input.execSql,
          plan: input.plan,
          response,
          stillCurrent: input.stillCurrent,
        })
      : // The rotation and what it carried committed together, so their pins
        // advance together: a missing acknowledgement refuses the whole batch.
        await acknowledgeContainerMutationBatch({
          execSql: input.execSql,
          plans: [input.plan, ...carriedPlans.map(({ plan }) => plan)],
          responses: [response, ...(response.containerRekeys ?? [])],
          stillCurrent: input.stillCurrent,
        });
  if (!acknowledged || input.stillCurrent?.() === false) return null;

  try {
    rememberVerifiedContainerHeads({
      execSql: input.execSql,
      organizationId: input.author.organizationId,
      heads: [],
      policies: input.recitationPolicies,
    });
    scheduleHeldDescendantRecitations({
      apiClient: input.apiClient,
      author: input.author,
      execSql: input.execSql,
      // `plans` are the containers whose descendants get re-cited; they are
      // never re-cited themselves. A carried rekey already cites the current
      // path, so listing it here spares its recitation budget.
      plans: [input.plan, ...carriedPlans.map(({ plan }) => plan)],
      reportSecurityIncident: input.reportSecurityIncident,
      stillCurrent: input.recitationStillCurrent ?? input.stillCurrent,
    });
  } catch {
    // Optional cache population cannot change an acknowledged mutation result.
  }
  return {
    containerKey: input.containerKey,
    plan: input.plan,
    response,
  };
}
