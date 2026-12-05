import type {
  AccessEvent,
  DocumentContentKeyTarget,
  DocumentLinkAccessEventBody,
} from "@tearleads/crypto";
import type { HistorySegmentSizes } from "@tearleads/loro";
import type {
  ContainerWriterProjectionResponse,
  DocumentLinkSetMutationResponse,
  DocumentWriterProjectionResponse,
} from "@tearleads/validators/response";
import {
  acknowledgedDocumentLinkSetMutation,
  persistedDocumentStateFromAcknowledgement,
} from "../../../data/documents/shared/responses";
import { acknowledgeDocumentMutation } from "../../../data/documents/shared/sync/mutationAcknowledgement";
import type { DocumentSyncSubmitFailure } from "../../../data/documents/shared/sync/syncSubmitFailure";
import type {
  DocumentCreateAuthor,
  DocumentLinkSetFailureHandler,
  DocumentLinkSetMutationApi,
  DocumentLinkSetMutationOperation,
  RelinkRemoteDocumentResult,
} from "../../../data/documents/shared/types";
import {
  nullOnProjectionVerificationCancellation,
  type ProjectionUserKeyResolver,
  type ReferencedPrincipalPolicyWarmer,
  requireProjectionUserKeyResolver,
} from "../../../data/keyingProjectionVerification";
import { documentMayHaveAttachments } from "../../../data/persistence/documents/documentAttachmentPresence";
import type { UnwrapSecretKey } from "../../../data/shared/unwrapSecretKeys";
import type { ExecSql } from "../../../data/sqlite/sqlSchema";
import { recordDocumentAuthorAccessFailure } from "../authorAccessFailure";
import type { SubtreePurgeRoot } from "../purge/subtreePurgeScope";
import type { RemoteDocumentCollaborators } from "../remote/remoteDocumentCollaborators";
import type { DocumentSyncTraceEmitter } from "../sync/syncTrace";
import { buildMaterializedDocumentLinkSetMutationPlan } from "./index";
import {
  type LinkSetAttachmentReuse,
  prepareDocumentLinkBlobRewraps,
  reuseCommittedBlobRewraps,
} from "./linkSetBlobRewraps";
import {
  holdsLinkSetRefusals,
  INITIAL_LINK_SET_LEG_STATE,
  type LinkSetLegAttempt,
  type LinkSetSubmitFailure,
  linkSetAttemptEvent,
  type PreparedLinkSetRewraps,
  recordLinkSetLegRewraps,
  startLinkSetLegAttempt,
  transitionLinkSetLeg,
} from "./linkSetLegMachine";
import { seedLinkSetWriterProjection } from "./linkSetProjectionSeed";
import { fixedLinkSetPlan, submitLinkSetLeg } from "./linkSetSubmit";

/** Hand a refusal the leg does not recover from to its host and caller. */
function reportLinkSetFailure(
  input: Pick<RelinkRemoteDocumentInput, "onFailure">,
  failure: LinkSetSubmitFailure,
): void {
  failure.report?.();
  input.onFailure?.({
    code: failure.code,
    message: failure.message,
    status: failure.status,
  });
}

interface LinkSetProjectionFetch<TProjection> {
  failure: LinkSetSubmitFailure | null;
  projection: TProjection | null;
}

// Cold-cache projection fetches must keep their HTTP status: collapsing a
// 403 to null would leave an access-denied link/unlink routinely retriable
// instead of parking its move for the access-restored signal (row 7).
async function fetchLinkSetProjection<TProjection>(input: {
  fetchProjectionResult: () => Promise<
    | { readonly data: TProjection; readonly ok: true }
    | DocumentSyncSubmitFailure
  >;
}): Promise<LinkSetProjectionFetch<TProjection>> {
  const result = await input.fetchProjectionResult();
  if (result.ok) {
    return { failure: null, projection: result.data };
  }
  return {
    failure: {
      code: result.code,
      message: result.message,
      report: result.report,
      status: result.status,
    },
    projection: null,
  };
}

function fetchLinkSetDocumentProjection(
  apiClient: DocumentLinkSetMutationApi,
  documentId: string,
  stillCurrent: (() => boolean) | undefined,
): Promise<LinkSetProjectionFetch<DocumentWriterProjectionResponse>> {
  return fetchLinkSetProjection({
    fetchProjectionResult: apiClient.getDocumentWriterProjectionResult.bind(
      apiClient,
      documentId,
      { reportErrors: false, stillCurrent },
    ),
  });
}

function fetchLinkSetContainerProjection(
  apiClient: DocumentLinkSetMutationApi,
  containerId: string,
  stillCurrent: (() => boolean) | undefined,
): Promise<LinkSetProjectionFetch<ContainerWriterProjectionResponse>> {
  return fetchLinkSetProjection({
    fetchProjectionResult: apiClient.getContainerWriterProjectionResult.bind(
      apiClient,
      containerId,
      { reportErrors: false, stillCurrent },
    ),
  });
}

async function completeRemoteDocumentLinkSet(input: {
  completedPlan: Parameters<typeof acknowledgedDocumentLinkSetMutation>[0];
  execSql: ExecSql;
  materializedPlan: Awaited<
    ReturnType<typeof buildMaterializedDocumentLinkSetMutationPlan>
  >;
  operation: DocumentLinkSetMutationOperation;
  response: DocumentLinkSetMutationResponse;
  stillCurrent?: (() => boolean) | undefined;
  targetContainerId: string;
  targetContainerProjection: ContainerWriterProjectionResponse;
  writerProjection: DocumentWriterProjectionResponse;
  apiClient: DocumentLinkSetMutationApi;
}): Promise<RelinkRemoteDocumentResult | null> {
  const acknowledged = acknowledgedDocumentLinkSetMutation(
    input.completedPlan,
    input.response,
  );
  const persistedState =
    persistedDocumentStateFromAcknowledgement(acknowledged);
  await acknowledgeDocumentMutation({
    bundleDigest: input.response.bundleDigest,
    execSql: input.execSql,
    plan: input.completedPlan,
    stillCurrent: input.stillCurrent,
  });
  await seedLinkSetWriterProjection({
    apiClient: input.apiClient,
    execSql: input.execSql,
    operation: input.operation,
    priorProjection: input.writerProjection,
    response: acknowledged,
    targetContainerId: input.targetContainerId,
    targetContainerProjection: input.targetContainerProjection,
    stillCurrent: input.stillCurrent,
  });
  if (input.stillCurrent?.() === false) return null;
  return {
    contentKey: input.materializedPlan.contentKey,
    contentKeyRotated: input.materializedPlan.contentKeyRotated,
    documentId: input.response.id,
    linkedContainerIds: [
      ...input.materializedPlan.plan.state.linkedContainerIds,
    ],
    persistedState,
    plan: input.completedPlan,
    response: input.response,
  };
}

/** What varies per link or unlink leg; the collaborators bind the rest. */
export interface RelinkRemoteDocumentRequest {
  /** Shared by the legs of one move or trash workflow. */
  attachmentReuse?: LinkSetAttachmentReuse | undefined;
  beforeSubmit?: (() => Promise<boolean>) | undefined;
  author: DocumentCreateAuthor;
  contentKey?: Uint8Array | undefined;
  documentId: string;
  expectedSubtreeRoot?: SubtreePurgeRoot | undefined;
  eventId?: string | undefined;
  /** Progress of an unlink baseline that goes through a stage. */
  onBaselineStageTrace?: DocumentSyncTraceEmitter | undefined;
  onFailure?: DocumentLinkSetFailureHandler | undefined;
  operation: DocumentLinkSetMutationOperation;
  resolveProjectionUserKey: ProjectionUserKeyResolver;
  /** The sizes an unlink cuts its baseline at; the defaults when absent. */
  rotationBaselineSegmentSizes?: HistorySegmentSizes | undefined;
  rotationSnapshot?: Uint8Array | undefined;
  signedAt?: string | undefined;
  stillCurrent?: (() => boolean) | undefined;
  targetContainerId: string;
  warmReferencedPrincipalPolicies?: ReferencedPrincipalPolicyWarmer | undefined;
}

interface RelinkRemoteDocumentInput extends RelinkRemoteDocumentRequest {
  apiClient: DocumentLinkSetMutationApi;
  execSql: ExecSql;
  targetSecretKey: UnwrapSecretKey;
}

/**
 * A leg that cited rewraps without listing and was refused because the
 * attachment set (or a re-cited key epoch) moved lists and retries once, as a
 * leg that listed would have; that first refusal is neither reported nor
 * retried once the operation is no longer current (`transitionLinkSetLeg`).
 */
export async function relinkRemoteDocument(
  remote: RemoteDocumentCollaborators,
  request: RelinkRemoteDocumentRequest,
): Promise<RelinkRemoteDocumentResult | null> {
  if (!remote.encapsulationSecretKey) {
    throw new Error(
      "Remote document link-set mutation requires an encapsulation key",
    );
  }
  const input: RelinkRemoteDocumentInput = {
    ...request,
    apiClient: remote.api,
    execSql: remote.execSql,
    targetSecretKey: remote.encapsulationSecretKey,
  };
  const reuse = input.attachmentReuse;
  let leg = INITIAL_LINK_SET_LEG_STATE;
  let result: RelinkRemoteDocumentResult | null = null;
  while (leg.status === "speculative" || leg.status === "fresh") {
    const attempt = { current: startLinkSetLegAttempt(leg) };
    const heldFailures: LinkSetSubmitFailure[] = [];
    result = await relinkRemoteDocumentOnce(input, attempt, (failure) => {
      if (holdsLinkSetRefusals(attempt.current)) heldFailures.push(failure);
      else reportLinkSetFailure(input, failure);
    }).catch((error: unknown) => {
      // A leg that threw may have committed before failing: list again next.
      if (reuse) reuse.committed = null;
      throw error;
    });
    const event = linkSetAttemptEvent({
      attempt: attempt.current,
      committed: result !== null,
      heldFailures,
      stillCurrent: input.stillCurrent?.() !== false,
    });
    if (reuse)
      reuse.committed =
        event.type === "attemptCommitted" ? event.rewraps : null;
    leg = transitionLinkSetLeg(leg, event);
  }
  if (leg.status === "failed") {
    for (const failure of leg.unreported) reportLinkSetFailure(input, failure);
  }
  return result;
}

/** The attempt in flight; preparation replaces it with what it signed. */
interface LinkSetAttemptSlot {
  current: LinkSetLegAttempt;
}

async function relinkRemoteDocumentOnce(
  input: RelinkRemoteDocumentInput,
  attempt: LinkSetAttemptSlot,
  onSubmitFailure: (failure: LinkSetSubmitFailure) => void,
): Promise<RelinkRemoteDocumentResult | null> {
  const resolveProjectionUserKey = requireProjectionUserKeyResolver(
    input.resolveProjectionUserKey,
    "Remote document link-set mutation",
  );
  const [writerFetch, targetContainerFetch] = await Promise.all([
    fetchLinkSetDocumentProjection(
      input.apiClient,
      input.documentId,
      input.stillCurrent,
    ),
    fetchLinkSetContainerProjection(
      input.apiClient,
      input.targetContainerId,
      input.stillCurrent,
    ),
  ]);
  if (!writerFetch.projection || !targetContainerFetch.projection) {
    // A failure the operation no longer waits for is not reported.
    if (input.stillCurrent?.() === false) return null;
    for (const failure of orderedProjectionFailures([
      writerFetch.failure,
      targetContainerFetch.failure,
    ])) {
      reportLinkSetFailure(input, failure);
    }
    return null;
  }
  const writerProjection = writerFetch.projection;
  const targetContainerProjection = targetContainerFetch.projection;
  if (input.stillCurrent?.() === false) return null;

  const fixed = await fixedLinkSetPlan(
    input,
    writerProjection,
    targetContainerProjection,
  );
  const materializedPlan = await prepareRemoteLinkSetMutation(
    { ...input, ...fixed, resolveProjectionUserKey },
    writerProjection,
    targetContainerProjection,
    attempt,
  );
  if (!materializedPlan) return null;
  const submitted = await submitLinkSetLeg(
    input,
    materializedPlan,
    fixed,
    onSubmitFailure,
  );
  if (!submitted) return null;
  const { completedPlan, response } = submitted;
  if (input.stillCurrent?.() === false) return null;
  return completeRemoteDocumentLinkSet({
    apiClient: input.apiClient,
    completedPlan,
    execSql: input.execSql,
    materializedPlan,
    operation: input.operation,
    response,
    stillCurrent: input.stillCurrent,
    targetContainerId: input.targetContainerId,
    targetContainerProjection,
    writerProjection,
  });
}

// Every projection failure reaches the handler: the queued-move accumulator
// classifies a vanished container from ANY coded container 404, so a document
// fetch failure must not hide a container one (or vice versa). A 403 is
// delivered last, so a single-slot consumer keeps the denial that parks the
// move (row 7) while the accumulator still sees both.
function orderedProjectionFailures(
  failures: readonly (LinkSetSubmitFailure | null)[],
): LinkSetSubmitFailure[] {
  const present = failures.filter(
    (failure): failure is LinkSetSubmitFailure => failure !== null,
  );
  return [
    ...present.filter((failure) => failure.status !== 403),
    ...present.filter((failure) => failure.status === 403),
  ];
}

/**
 * Rewraps a first attempt may sign without listing: the previous leg's
 * envelopes, or none when the local view holds no attachment for the
 * document. The server's binding check at commit refuses either if stale.
 */
async function speculativeBlobRewraps(
  input: RelinkRemoteDocumentInput,
  writerProjection: DocumentWriterProjectionResponse,
  targets: readonly DocumentContentKeyTarget[],
): Promise<{
  readonly rewraps: DocumentLinkAccessEventBody["blobRewraps"];
  readonly source: "reused" | "skipped";
} | null> {
  const committed = input.attachmentReuse?.committed;
  if (committed) {
    const reused = reuseCommittedBlobRewraps({
      committed,
      documentId: writerProjection.documentId,
      targets,
    });
    if (reused) return { rewraps: reused, source: "reused" };
    // The previous leg cited attachments this leg cannot re-cite: list them.
    if (committed.length > 0) return null;
  }
  if (
    await documentMayHaveAttachments(input.execSql, writerProjection.documentId)
  )
    return null;
  return { rewraps: [], source: "skipped" };
}

function prepareRemoteLinkSetMutation(
  input: RelinkRemoteDocumentInput & {
    resolveProjectionUserKey: ProjectionUserKeyResolver;
    signedAt: string;
    signedEvent: AccessEvent | undefined;
  },
  writerProjection: DocumentWriterProjectionResponse,
  targetContainerProjection: ContainerWriterProjectionResponse,
  attempt: LinkSetAttemptSlot,
) {
  const prepareBlobRewraps = async (
    targets: readonly DocumentContentKeyTarget[],
  ) => {
    const prepared: PreparedLinkSetRewraps = (attempt.current.listing ===
    "speculative"
      ? await speculativeBlobRewraps(input, writerProjection, targets)
      : null) ?? {
      rewraps: await prepareDocumentLinkBlobRewraps({
        ...input,
        refreshListing: attempt.current.listing === "fresh",
        targets,
        targetContainerProjection,
        writerProjection,
      }),
      source: "listed",
    };
    attempt.current = recordLinkSetLegRewraps(attempt.current, prepared);
    return prepared.rewraps;
  };
  return recordDocumentAuthorAccessFailure(
    () =>
      nullOnProjectionVerificationCancellation(() =>
        buildMaterializedDocumentLinkSetMutationPlan({
          author: input.author,
          dekLogApi: input.apiClient.getDocumentDekLog
            ? {
                getDocumentDekLog: input.apiClient.getDocumentDekLog.bind(
                  input.apiClient,
                ),
              }
            : undefined,
          expectedSubtreeRoot: input.expectedSubtreeRoot,
          prepareBlobRewraps,
          contentKey: input.contentKey,
          eventId: input.eventId,
          execSql: input.execSql,
          operation: input.operation,
          resolveProjectionUserKey: input.resolveProjectionUserKey,
          signedAt: input.signedAt,
          signedEvent: input.signedEvent,
          stillCurrent: input.stillCurrent,
          targetContainerProjection,
          targetSecretKey: input.targetSecretKey,
          warmReferencedPrincipalPolicies:
            input.warmReferencedPrincipalPolicies,
          writerProjection,
        }),
      ),
    input.onFailure,
  );
}
