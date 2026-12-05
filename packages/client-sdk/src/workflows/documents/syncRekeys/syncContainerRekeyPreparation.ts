import { KeyingVerificationError } from "@tearleads/crypto";
import type { DocumentWriterProjectionResponse } from "@tearleads/validators/response";
import { MAX_CONTAINER_PATH_LENGTH } from "@tearleads/validators/util";
import { acknowledgeContainerMutationBatch } from "../../../data/containers/shared/mutationAcknowledgement";
import type { MaterializedContainerRekeyPlan } from "../../../data/containers/shared/types";
import { assertDocumentWriterProjectionConsistent } from "../../../data/documents/shared/projection";
import { projectionVerificationOptions } from "../../../data/documents/shared/projection/projectionVerificationOptions";
import { requireProjectionUserKeyResolver } from "../../../data/keyingProjectionVerification";
import { assertProjectionVerificationCurrent } from "../../../data/keyingProjectionVerification/types";
import {
  submitContainerRotation,
  submitRotationCarryingDescendants,
} from "../../containers/child/mutationSubmit";
import type { RemoteDocumentSyncPass } from "../sync/remoteDocumentSyncPass";
import { refreshSyncAttemptWriterProjection } from "../syncFailures";
import { shouldRetrySyncWithFreshWriterProjection } from "../syncFailures/syncFailureClassification";
import { DocumentAncestorRepairAbandonedError } from "../syncFailures/syncRepairAbandon";
import { buildAutomaticContainerRekeys } from "./syncAutomaticContainerRekeys";

/**
 * Repairs committed during one sync pass, keyed by the pass object that one
 * `syncRemoteDocument` call builds and hands to all three attempts. The sync
 * loop explicitly prepares each attempt, so a counter local to one call would
 * not bound the whole pass.
 */
const passRepairTotals = new WeakMap<RemoteDocumentSyncPass, number>();

/**
 * Passes whose inline repairs the server refused for stranding a level above a
 * directly granted container. The write's flat rekey list cannot say which
 * descendants each repair must carry; a standalone rekey can, so the rest of
 * the pass commits every repair standalone before writing.
 */
const standaloneRepairPasses = new WeakSet<RemoteDocumentSyncPass>();

export function requiresStandaloneAncestorRepairs(
  sync: RemoteDocumentSyncPass,
): boolean {
  return standaloneRepairPasses.has(sync);
}

export function requireStandaloneAncestorRepairs(
  sync: RemoteDocumentSyncPass,
): void {
  standaloneRepairPasses.add(sync);
}

/** A refusal the writer cannot clear by retrying, as opposed to 5xx/offline. */
function isTerminalRepairStatus(status: number | null): boolean {
  return status === 401 || status === 402 || status === 403;
}

/**
 * One standalone repair. Prefers the status-bearing rekey: a permanent refusal
 * (403 once ancestor write access is revoked, 402) must leave a durable record,
 * while a 5xx or an offline blip must not, and plain `rekeyContainer` collapses
 * both to null. It is also the only way to learn which descendant rekeys this
 * repair must carry. An adapter without it still repairs; its refusals are just
 * reported as an ordinary abandon.
 */
function submitStandaloneRepair(
  sync: RemoteDocumentSyncPass,
  plan: MaterializedContainerRekeyPlan["plan"],
  writerProjection: MaterializedContainerRekeyPlan["writerProjection"],
) {
  const options = {
    expectedPaymentRequiredOrganizationId: plan.state.organizationId,
  };
  const { getContainerWriterProjection, rekeyContainerResult } = sync.apiClient;
  return submitRotationCarryingDescendants({
    carriedRekeys: getContainerWriterProjection && {
      planning: {
        apiClient: {
          getContainerWriterProjection: getContainerWriterProjection.bind(
            sync.apiClient,
          ),
        },
        author: sync.author,
        execSql: sync.execSql,
        resolveProjectionUserKey: requireProjectionUserKeyResolver(
          sync.resolveProjectionUserKey,
          "Document ancestor repair",
        ),
        stillCurrent: sync.stillCurrent,
        targetSecretKey: sync.targetSecretKey,
        warmReferencedPrincipalPolicies: sync.warmReferencedPrincipalPolicies,
      },
      rotated: async () => writerProjection,
    },
    stillCurrent: sync.stillCurrent,
    submit: (carried) => {
      const request = carried.length
        ? { ...plan.request, containerRekeys: [...carried] }
        : plan.request;
      return submitContainerRotation({
        plain: () =>
          sync.apiClient.rekeyContainer(plan.containerId, request, options),
        result: rekeyContainerResult
          ? () =>
              rekeyContainerResult.call(
                sync.apiClient,
                plan.containerId,
                request,
                { ...options, reportErrors: false },
              )
          : undefined,
      });
    },
  });
}

async function abandonRefusedRepair(
  sync: RemoteDocumentSyncPass,
  containerId: string,
  result: Awaited<ReturnType<typeof submitStandaloneRepair>>["result"],
): Promise<never> {
  if (!result.ok && isTerminalRepairStatus(result.status)) {
    await sync.onTerminalSubmitFailure?.({
      code:
        result.code === "organization_two_factor_required"
          ? result.code
          : "document_ancestor_repair_refused",
      message: `Ancestor repair refused for ${containerId}`,
      ok: false,
      report: () => undefined,
      status: result.status,
    });
  }
  throw new DocumentAncestorRepairAbandonedError("refused");
}

/** A repair and everything it carried committed together. */
function markRepaired(
  repairedIds: Set<string>,
  plan: { readonly containerId: string },
  carriedPlans: readonly { readonly plan: { readonly containerId: string } }[],
): void {
  repairedIds.add(plan.containerId);
  for (const carried of carriedPlans) {
    repairedIds.add(carried.plan.containerId);
  }
}

async function commitRepairPrefix(input: {
  plans: readonly MaterializedContainerRekeyPlan[];
  repairedIds: Set<string>;
  sync: RemoteDocumentSyncPass;
}): Promise<number> {
  let committed = 0;
  for (const { plan, writerProjection } of input.plans) {
    assertProjectionVerificationCurrent(input.sync.stillCurrent);
    if (input.sync.isRemoteSyncBlocked?.(plan.state.organizationId)) {
      throw new DocumentAncestorRepairAbandonedError("blocked");
    }
    if (input.repairedIds.has(plan.containerId)) {
      throw new DocumentAncestorRepairAbandonedError("peer-rotation");
    }
    const { carriedPlans, result } = await submitStandaloneRepair(
      input.sync,
      plan,
      writerProjection,
    );
    const response = result.ok ? result.data : null;
    // Deliberately not ContainerKekRepairRequiredError: that is classified as
    // retryable, so a handled refusal would re-sign the whole prefix before
    // failing again, and the retry never reaches onTerminalSubmitFailure
    // regardless, because this throws before submission.
    if (!response) {
      return abandonRefusedRepair(input.sync, plan.containerId, result);
    }
    // What a repair carried committed with it, so the pins advance together.
    const acknowledged = await acknowledgeContainerMutationBatch({
      execSql: input.sync.execSql,
      plans: [plan, ...carriedPlans.map((carried) => carried.plan)],
      responses: [response, ...(response.containerRekeys ?? [])],
      stillCurrent: input.sync.stillCurrent,
    });
    if (!acknowledged) {
      // A refused guarded transaction is usually a generation flip; surface it
      // as the shared cancellation so syncRemoteDocument returns null instead
      // of reporting a routine flip as a sync failure.
      assertProjectionVerificationCurrent(input.sync.stillCurrent);
      throw new Error("Document ancestor repair was superseded");
    }
    markRepaired(input.repairedIds, plan, carriedPlans);
    committed += 1 + carriedPlans.length;
    // The rest of this prefix was signed before the carry. A plan for a carried
    // container extends a superseded head, and one below it pins an epoch that
    // was never minted. Stop here; the caller refetches and re-plans.
    if (carriedPlans.length > 0) return committed;
  }
  return committed;
}

/**
 * Large repairs commit a bounded prefix; the last batch stays atomic with content.
 * A tighter local resource budget may be used, but never above the protocol cap.
 */
export async function prepareAutomaticContainerRekeys(
  sync: RemoteDocumentSyncPass,
  initialProjection: DocumentWriterProjectionResponse,
  maxRepairs = MAX_CONTAINER_PATH_LENGTH,
): Promise<{
  plans: readonly MaterializedContainerRekeyPlan[];
  projection: DocumentWriterProjectionResponse;
}> {
  if (initialProjection.documentId !== sync.documentId) {
    throw new KeyingVerificationError(
      "object_mismatch",
      "Document ancestor repair projection targets another document",
    );
  }
  let projection = initialProjection;
  const repairedIds = new Set<string>();
  // `repairedIds` only breaks a loop within one preparation. An explicit sync
  // retry starts another preparation with a fresh set. Bound the
  // work by the deepest authorizing path the protocol allows, counted across
  // the whole pass rather than per call: no honest chain needs more repairs
  // than that, so re-entry cannot multiply the budget.
  for (;;) {
    const batch = await buildAutomaticContainerRekeys(sync, projection);
    const commitsStandalone =
      batch.hasMore ||
      (batch.plans.length > 0 && standaloneRepairPasses.has(sync));
    if (!commitsStandalone) return { plans: batch.plans, projection };
    // Standalone mutations require authentic document scope before any request.
    // Persist the verified heads here, unlike the inline path: a committed
    // repair is acknowledged against the latest durable pin, and a repaired
    // ancestor is always past epoch 1, so a device that has never pinned it
    // would reject its own acknowledgement after the server already committed
    // the rekey. The inline path needs no pin because the sync response
    // re-verifies and pins before anything is acknowledged.
    await assertDocumentWriterProjectionConsistent(projection, {
      ...projectionVerificationOptions(sync),
      persistVerificationCheckpoints: true,
      allowStaleContentKeyBundle: true,
    });
    // Charge what this prefix can still commit, then settle to what it did: it
    // stops early after a repair that carried something, and charging the plans
    // it never submitted would spend the budget on work that did not happen.
    const committedBefore = passRepairTotals.get(sync) ?? 0;
    if (
      committedBefore + batch.plans.length >
      Math.min(maxRepairs, MAX_CONTAINER_PATH_LENGTH)
    ) {
      throw new DocumentAncestorRepairAbandonedError("depth-budget");
    }
    passRepairTotals.set(
      sync,
      committedBefore +
        (await commitRepairPrefix({ plans: batch.plans, repairedIds, sync })),
    );
    const fresh = await refreshSyncAttemptWriterProjection({
      apiClient: sync.apiClient,
      documentId: sync.documentId,
      onRemoteDocumentDeleted: sync.onRemoteDocumentDeleted,
      onSyncAbandoned: sync.onSyncAbandoned,
      onSyncTrace: sync.onSyncTrace,
      // Always a write-bearing pass, so a terminal projection failure (a 403
      // after revocation mid-repair) must leave the durable record that the
      // queued writes are blocked. onReadOnlyProjectionFailure is documented
      // for passes without queued writes and would not apply here.
      onTerminalFailure: sync.onTerminalSubmitFailure,
      stillCurrent: sync.stillCurrent,
    });
    if (!fresh) {
      // refreshSyncAttemptWriterProjection returns null on a generation flip.
      assertProjectionVerificationCurrent(sync.stillCurrent);
      // It has already called onSyncAbandoned by this point, and on a coded 404
      // ran the verified local teardown, so a bare Error would double-signal as
      // an abandon plus a sync-lane crash.
      throw new DocumentAncestorRepairAbandonedError("unrefreshable");
    }
    // The scope check above guards the first round only; a refetched projection
    // is server-supplied too, and nothing in the refresh path proves it names
    // the document this repair is for.
    if (fresh.documentId !== sync.documentId) {
      throw new KeyingVerificationError(
        "object_mismatch",
        "Document ancestor repair projection targets another document",
      );
    }
    projection = fresh;
  }
}

/** An explicit preparation retry may commit repairs; plan retries never do. */
export async function prepareSyncAttemptContainerRekeys(
  sync: RemoteDocumentSyncPass,
  projection: DocumentWriterProjectionResponse,
) {
  try {
    return await prepareAutomaticContainerRekeys(sync, projection);
  } catch (error) {
    if (
      !sync.apiClient.evictDocumentWriterProjection ||
      !shouldRetrySyncWithFreshWriterProjection(error)
    )
      throw error;
  }
  const fresh = await refreshSyncAttemptWriterProjection({
    apiClient: sync.apiClient,
    documentId: sync.documentId,
    onRemoteDocumentDeleted: sync.onRemoteDocumentDeleted,
    onSyncAbandoned: sync.onSyncAbandoned,
    onSyncTrace: sync.onSyncTrace,
    onTerminalFailure: sync.onTerminalSubmitFailure,
    stillCurrent: sync.stillCurrent,
  });
  return fresh ? prepareAutomaticContainerRekeys(sync, fresh) : null;
}
