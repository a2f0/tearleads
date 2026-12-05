import {
  DEFAULT_DOCUMENT_ACCESS_EPOCH,
  DEFAULT_DOCUMENT_KIND,
} from "../../../data/documents/documentConstants";
import {
  applyDocumentPlacementIntentCancellationInTransaction,
  planDocumentPlacementIntentCancellation,
  StaleDocumentMoveCancelError,
} from "../../../data/persistence/container-contents/documentMoveIntentCancel";
import { defaultDocumentsPersistence } from "../../documents";
import { relinkContainerDocumentLocally } from "../documentLinks/documentLocalRelink";
import type {
  DocumentStructuralMutationHost,
  DocumentStructuralMutationRuntime,
  SetLinkedContainerIdsForDocument,
} from "../documentQueries/documentStructureTypes";

export type CancelDocumentMoveResult =
  | { readonly cancelled: false }
  | {
      readonly cancelled: true;
      readonly linkedContainerIds: ReadonlyArray<string>;
      readonly mode: "reverted" | "reconciled_partial";
      readonly restoredContainerId: string | null;
    };

function buildDocumentSummaryForCancel(
  stored: NonNullable<
    Awaited<ReturnType<typeof defaultDocumentsPersistence.loadDocument>>
  >,
  localId: string,
) {
  return {
    accessStateHash: stored.accessStateHash ?? null,
    containerId: stored.containerId,
    documentId: stored.documentId,
    documentKind: stored.documentKind ?? DEFAULT_DOCUMENT_KIND,
    ...(stored.effectiveAccessLevel
      ? { effectiveAccessLevel: stored.effectiveAccessLevel }
      : {}),
    icon: stored.icon ?? null,
    id: localId,
    title: stored.title ?? "",
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Cancels a queued, blocked, denied, unavailable, or partially applied
 * document placement intent:
 * - Pre-commit moves roll back `document_container_projection` and
 *   `document_projection.container_id` to the surviving source container.
 * - Partial moves (`move_partially_applied`) drop the stuck unlink intent and
 *   reconcile local projections to the surviving remote link set so both links
 *   remain visible and manageable.
 */
export async function cancelDocumentMove<TRuntime>(input: {
  readonly host: DocumentStructuralMutationHost<TRuntime>;
  readonly localId: string;
  readonly runtime: DocumentStructuralMutationRuntime;
  readonly setLinkedContainerIdsForDocument?:
    | SetLinkedContainerIdsForDocument
    | undefined;
}): Promise<CancelDocumentMoveResult> {
  if (input.runtime.infra.dbStatus !== "ready") {
    return { cancelled: false };
  }
  const execSql = input.runtime.infra.execSql;
  const plan = await planDocumentPlacementIntentCancellation(
    execSql,
    input.localId,
  );
  if (!plan) {
    return { cancelled: false };
  }

  const stored = await defaultDocumentsPersistence.loadDocument(
    execSql,
    input.localId,
  );
  if (!stored) {
    return { cancelled: false };
  }
  const currentDocumentStore = input.host.openDocumentStore({
    containerId: stored.containerId,
    documentId: stored.documentId,
    localId: input.localId,
  });
  if (!(await currentDocumentStore.ensureInitialized())) {
    return { cancelled: false };
  }

  let relinked: Awaited<ReturnType<typeof relinkContainerDocumentLocally>>;
  try {
    relinked = await relinkContainerDocumentLocally({
      accessEpoch: stored.accessEpoch ?? DEFAULT_DOCUMENT_ACCESS_EPOCH,
      commitSideEffect: (transactionExecSql) =>
        applyDocumentPlacementIntentCancellationInTransaction(
          transactionExecSql,
          plan,
        ),
      currentDocumentStore,
      host: input.host,
      note: buildDocumentSummaryForCancel(stored, input.localId),
      requestSync: false,
      runtime: input.runtime,
      targetContainerId: plan.restoredContainerId,
    });
  } catch (error) {
    if (error instanceof StaleDocumentMoveCancelError) {
      return { cancelled: false };
    }
    throw error;
  }
  if (!relinked) {
    return { cancelled: false };
  }

  input.setLinkedContainerIdsForDocument?.(
    plan.documentId,
    plan.linkedContainerIds,
  );
  input.runtime.util.log(
    `Container contents: cancelled document move for ${input.localId} (${plan.mode} -> ${plan.restoredContainerId ?? "recovery"})`,
  );
  return {
    cancelled: true,
    linkedContainerIds: plan.linkedContainerIds,
    mode: plan.mode,
    restoredContainerId: plan.restoredContainerId,
  };
}
