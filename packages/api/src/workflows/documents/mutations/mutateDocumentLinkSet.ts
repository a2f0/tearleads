import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import { normalizeDocumentAccessEventBody } from "@tearleads/crypto";
import type { DocumentLinkSetMutationRequest } from "@tearleads/validators/request";
import type { DocumentLinkSetMutationResponse } from "@tearleads/validators/response";
import type { StoredAccessManifestHead } from "../../../access/read/accessManifestStore";
import { resolveCurrentDocumentKekTargets } from "../../../access/read/documentKekTargets";
import { storeVerifiedAccessManifestInTransaction } from "../../../access/write/accessManifestStore";
import { storeDocumentContentKeyBundleInTransaction } from "../../../access/write/documentContentKeyStore";
import { recordDocumentManifestObservationInTransaction } from "../../../access/write/documentManifestObservationStore";
import { assertOrganizationCanSync } from "../../billing/organizationSyncEligibility";
import {
  type AppliedContainerRekey,
  applyContainerRekeys,
} from "../../containers/mutations";
import { assertOrganizationProfileBindingPreserved } from "../../organizations/organizationProfileBindingInvariant";
import { appendOrganizationReadModelChangeInTransaction } from "../../organizations/readModelChanges";
import {
  assertRosterProfileBindingPreserved,
  type RepairedRosterProfileBinding,
} from "../../organizations/rosterProfileBindingInvariant";
import { markStoredDocumentManifest } from "../markStoredDocumentManifest";
import {
  appendAtomicRotationBaseline,
  assertAtomicRotationBaselineCoversCommittedFrontier,
  assertBaselinelessUnlinkHasEmptyCommittedFrontier,
} from "./atomicRotationBaseline";
import { DocumentMutationError, toMutationError } from "./errors";
import { assertLinkKeepsCommittedContentKeyEpoch } from "./linkContentKeyEpoch";
import {
  applyDocumentLinkBlobRewraps,
  lockDocumentLinkBlobRewraps,
} from "./linkSetBlobRewraps";
import { lockDocumentLinkSetMutationHeads } from "./linkSetMutationLocks";
import {
  assertDocumentCanRelink,
  assertDocumentLinkSetCanAdvance,
  recordDocumentLinkSetChange,
} from "./shared/documentRows";
import {
  documentMutationAcknowledgement,
  toStoredContentKeyBundleInput,
  verifiedDocumentKekTargetsFromResolved,
} from "./shared/records";
import {
  loadCurrentDocumentManifest,
  verifyDocumentEvent,
  verifyDocumentLinkSetMutationAuthorizationFromRequest,
} from "./shared/verification";
import type { StagedBaselineCommit } from "./stagedBaselineCommit";
import { ensureCurrentDocumentAccess } from "./syncAccess";
import type { MutateDocumentLinkSetInput } from "./types";

export interface DocumentLinkSetMutationWorkflowResult {
  readonly containerPaths: Readonly<Record<string, readonly string[]>>;
  readonly containerRekeys: readonly AppliedContainerRekey[];
  readonly insertedUpdateIds: readonly string[];
  /** The document's KEK target containers after the mutation. */
  readonly linkedContainerIds: readonly string[];
  readonly response: DocumentLinkSetMutationResponse;
}

interface MutateDocumentLinkSetWithExecutorInput {
  readonly documentId: string;
  readonly eventType: "document.link" | "document.unlink";
  readonly executor: DatabaseTransaction;
  readonly fingerprint: string;
  readonly request: DocumentLinkSetMutationRequest;
  readonly userId: string;
}

function requireMutationRotationBaseline(input: {
  readonly eventType: "document.link" | "document.unlink";
  readonly request: DocumentLinkSetMutationRequest;
}) {
  const baseline = input.request.rotationBaseline;
  if (input.request.baselineStageId !== undefined && !baseline) {
    throw new DocumentMutationError(
      "A staged rotation baseline is committed with its final segment",
      400,
    );
  }
  if (input.eventType === "document.link") {
    if (baseline) {
      throw new DocumentMutationError(
        "Document link must not include a rotation baseline",
        400,
      );
    }
    return null;
  }
  // An unlink may omit its rotation baseline only when the document has no
  // committed updates; advanceDocumentLinkSet proves that emptiness under the
  // manifest-head lock before replacing the link set.
  return baseline ?? null;
}

async function toDocumentLinkSetMutationResult(input: {
  readonly containerRekeys: readonly AppliedContainerRekey[];
  readonly contentKeyBundle: Awaited<
    ReturnType<typeof storeDocumentContentKeyBundleInTransaction>
  >;
  readonly documentId: string;
  readonly insertedUpdateIds: readonly string[];
  readonly manifest: Parameters<typeof documentMutationAcknowledgement>[0];
  readonly targetContainerPath?:
    | readonly { readonly state: { readonly containerId: string } }[]
    | undefined;
}): Promise<DocumentLinkSetMutationWorkflowResult> {
  const containerPaths: Record<string, readonly string[]> = {
    ...input.contentKeyBundle.currentTargets.containerPaths,
  };
  const targetLeaf = input.targetContainerPath?.at(-1);
  if (targetLeaf && input.targetContainerPath) {
    containerPaths[targetLeaf.state.containerId] =
      input.targetContainerPath.map((entry) => entry.state.containerId);
  }
  return {
    containerPaths,
    containerRekeys: input.containerRekeys,
    insertedUpdateIds: input.insertedUpdateIds,
    linkedContainerIds: input.contentKeyBundle.currentTargets.targets.map(
      (target) => target.containerId,
    ),
    response: {
      id: input.documentId,
      ...(await documentMutationAcknowledgement(
        input.manifest,
        input.contentKeyBundle,
      )),
    },
  };
}

/** What an unlink that names a stage commits it with. */
function stagedBaselineRequest(input: {
  readonly request: DocumentLinkSetMutationRequest;
  readonly userId: string;
}) {
  const { baselineStageId } = input.request;
  return baselineStageId === undefined
    ? undefined
    : {
        baselineStageId,
        requestContentKeyEpoch: input.request.contentKeyBundle.contentKeyEpoch,
        userId: input.userId,
      };
}

async function advanceDocumentLinkSet(input: {
  readonly baseline: DocumentLinkSetMutationRequest["rotationBaseline"];
  readonly documentId: string;
  readonly eventType: "document.link" | "document.unlink";
  readonly executor: DatabaseTransaction;
  readonly lockedHead: StoredAccessManifestHead | null;
  readonly manifest: Parameters<typeof documentMutationAcknowledgement>[0];
  readonly previousManifest: Parameters<
    typeof documentMutationAcknowledgement
  >[0];
  readonly request: DocumentLinkSetMutationRequest;
  readonly userId: string;
}) {
  let stagedBaseline: StagedBaselineCommit | null = null;
  await assertDocumentLinkSetCanAdvance(input);
  await storeVerifiedAccessManifestInTransaction(
    { verifiedManifest: input.manifest },
    input.executor,
  );
  await markStoredDocumentManifest(input.executor, input.manifest.manifestHash);
  if (input.baseline) {
    stagedBaseline = await assertAtomicRotationBaselineCoversCommittedFrontier(
      input.executor,
      {
        baseline: input.baseline,
        documentId: input.documentId,
        stage: stagedBaselineRequest(input),
      },
    );
  } else if (input.eventType === "document.unlink") {
    await assertBaselinelessUnlinkHasEmptyCommittedFrontier(input.executor, {
      documentId: input.documentId,
    });
  } else {
    await assertLinkKeepsCommittedContentKeyEpoch({
      contentKeyEpoch: input.request.contentKeyBundle.contentKeyEpoch,
      documentId: input.documentId,
      executor: input.executor,
    });
  }
  const contentKeyBundle = await storeDocumentContentKeyBundleInTransaction(
    toStoredContentKeyBundleInput(
      input.documentId,
      input.request.contentKeyBundle,
    ),
    input.executor,
  );
  return { contentKeyBundle, stagedBaseline };
}

async function lockDocumentLinkSetMutationFrontier(input: {
  readonly documentId: string;
  readonly executor: DatabaseTransaction;
  readonly request: DocumentLinkSetMutationRequest;
}) {
  const observed = await loadCurrentDocumentManifest(
    input.documentId,
    input.executor,
  );
  const lockedHeads = await lockDocumentLinkSetMutationHeads({
    ...input,
    previousLinkedContainerIds: observed.state.linkedContainerIds,
  });
  const locked = await loadCurrentDocumentManifest(
    input.documentId,
    input.executor,
    lockedHeads.documentHead,
  );
  if (locked.manifestHash !== observed.manifestHash) {
    throw new DocumentMutationError("Document manifest is stale", 409);
  }
  return { previousManifest: locked, lockedHeads };
}

async function preauthorizeDocumentLinkSetMutation(input: {
  readonly documentId: string;
  readonly executor: DatabaseTransaction;
  readonly userId: string;
}): Promise<string> {
  const currentTargets = await resolveCurrentDocumentKekTargets(
    input.documentId,
    input.executor,
  );
  await ensureCurrentDocumentAccess({
    containerIds: currentTargets.targets.map((target) => target.containerId),
    executor: input.executor,
    minimumAccessLevel: "write",
    userId: input.userId,
  });
  return currentTargets.organizationId;
}

async function appendRepairedRosterProfileChanges(
  executor: DatabaseTransaction,
  bindings: readonly RepairedRosterProfileBinding[],
): Promise<void> {
  const organizationIds = new Set(
    bindings.map((binding) => binding.organizationId),
  );
  for (const organizationId of organizationIds) {
    await appendOrganizationReadModelChangeInTransaction(executor, {
      lanes: ["directory"],
      organizationId,
    });
  }
}

async function appendMutationRotationBaseline(
  input: MutateDocumentLinkSetWithExecutorInput,
  authorization: Awaited<
    ReturnType<typeof verifyDocumentLinkSetMutationAuthorizationFromRequest>
  >,
  {
    contentKeyBundle,
    stagedBaseline,
  }: Awaited<ReturnType<typeof advanceDocumentLinkSet>>,
  rotationBaseline: NonNullable<
    DocumentLinkSetMutationRequest["rotationBaseline"]
  > | null,
): Promise<readonly string[]> {
  if (!rotationBaseline) {
    return [];
  }
  return appendAtomicRotationBaseline({
    baseline: rotationBaseline,
    contentKeyCommitment: contentKeyBundle.contentKeyCommitment,
    documentId: input.documentId,
    executor: input.executor,
    fingerprint: input.fingerprint,
    manifest: authorization.manifest,
    request: input.request,
    stagedBaseline,
    userId: input.userId,
    writeAuthorization: {
      authorizingContainerPaths: authorization.authorizingContainerPaths,
      documentKekTargets: verifiedDocumentKekTargetsFromResolved(
        contentKeyBundle.currentTargets,
      ),
      documentManifest: authorization.manifest,
      principalPolicies: authorization.principalPolicies,
    },
  });
}

/** Bound organization and roster profiles keep their validated link shape. */
async function assertProfileBindingsPreserved(
  input: Parameters<typeof assertRosterProfileBindingPreserved>[0],
): Promise<readonly RepairedRosterProfileBinding[]> {
  await assertOrganizationProfileBindingPreserved(input);
  return assertRosterProfileBindingPreserved(input);
}

async function commitLinkSetSideEffects(input: {
  readonly advanced: Awaited<ReturnType<typeof advanceDocumentLinkSet>>;
  readonly authorization: Awaited<
    ReturnType<typeof verifyDocumentLinkSetMutationAuthorizationFromRequest>
  >;
  readonly blobRewraps: Awaited<ReturnType<typeof prepareDocumentBlobRewraps>>;
  readonly mutation: MutateDocumentLinkSetWithExecutorInput;
  readonly previousManifest: Parameters<
    typeof documentMutationAcknowledgement
  >[0];
  readonly repairedRosterProfileBindings: readonly RepairedRosterProfileBinding[];
  readonly rotationBaseline: NonNullable<
    DocumentLinkSetMutationRequest["rotationBaseline"]
  > | null;
}): Promise<readonly string[]> {
  const { manifest } = input.authorization;
  await recordDocumentManifestObservationInTransaction(
    input.mutation.executor,
    {
      documentId: input.mutation.documentId,
      manifestHash: manifest.manifestHash,
      userId: input.mutation.userId,
    },
  );
  const insertedUpdateIds = await appendMutationRotationBaseline(
    input.mutation,
    input.authorization,
    input.advanced,
    input.rotationBaseline,
  );
  // Touch containers after baseline insertion so container row locks stay
  // short and `skipDocumentTouch` reflects actual inserted updates (whose
  // `count_document_updates` trigger already stamped `documents`).
  await recordDocumentLinkSetChange({
    documentId: input.mutation.documentId,
    executor: input.mutation.executor,
    incrementAttributionRevision:
      input.mutation.eventType === "document.unlink",
    linkedContainerIds: manifest.state.linkedContainerIds,
    previousLinkedContainerIds: input.previousManifest.state.linkedContainerIds,
    ...(insertedUpdateIds.length > 0 ? { skipDocumentTouch: true } : {}),
  });
  await applyDocumentLinkBlobRewraps({
    ...input.mutation,
    rewraps: input.blobRewraps,
  });
  await appendRepairedRosterProfileChanges(
    input.mutation.executor,
    input.repairedRosterProfileBindings,
  );
  return insertedUpdateIds;
}

/**
 * The organization comes from the content-key store's post-store target read:
 * the document head is held FOR UPDATE and its manifest's organization was
 * asserted, so a fresh resolution would return the same one.
 */
async function mutateDocumentLinkSetWithExecutor(
  input: MutateDocumentLinkSetWithExecutorInput,
): Promise<{
  readonly organizationId: string;
  readonly result: DocumentLinkSetMutationWorkflowResult;
}> {
  try {
    await assertDocumentCanRelink({
      documentId: input.documentId,
      executor: input.executor,
    });
    const event = await verifyDocumentEvent({
      body: input.request.body,
      event: input.request.event,
      expectedDocumentId: input.documentId,
      expectedEventType: input.eventType,
      executor: input.executor,
      fingerprint: input.fingerprint,
      userId: input.userId,
    });
    // Reject unauthorized callers before acquiring organization-wide rekey
    // locks. Mutable authorization is repeated below after the merged lock
    // plan is held; this first pass prevents a caller who only knows a
    // document UUID from using this route to serialize another tenant.
    const organizationId = await preauthorizeDocumentLinkSetMutation({
      documentId: input.documentId,
      executor: input.executor,
      userId: input.userId,
    });
    // Rekeys and the document organization share one group -> sorted-org lock
    // plan. Locking the document organization after independently sorted rekey
    // organizations permits opposing cross-organization requests to deadlock.
    const containerRekeys = await applyContainerRekeys({
      additionalOrganizationIds: [organizationId],
      executor: input.executor,
      fingerprint: input.fingerprint,
      requests: input.request.containerRekeys,
      userId: input.userId,
    });
    const { previousManifest, lockedHeads } =
      await lockDocumentLinkSetMutationFrontier(input);
    const authorization =
      await verifyDocumentLinkSetMutationAuthorizationFromRequest({
        event,
        executor: input.executor,
        lockedContainerHeads: lockedHeads.containerHeads,
        previousManifest,
        request: input.request,
      });
    const { manifest } = authorization;
    if (manifest.state.organizationId !== organizationId) {
      throw new DocumentMutationError("Document organization mismatch", 409);
    }
    const repairedRosterProfileBindings = await assertProfileBindingsPreserved({
      executor: input.executor,
      manifest,
    });
    const blobRewraps = await prepareDocumentBlobRewraps(input, event.body);
    const rotationBaseline = requireMutationRotationBaseline(input);
    const advanced = await advanceDocumentLinkSet({
      ...input,
      baseline: rotationBaseline ?? undefined,
      lockedHead: lockedHeads.documentHead,
      manifest,
      previousManifest,
    });
    const { contentKeyBundle } = advanced;
    const insertedUpdateIds = await commitLinkSetSideEffects({
      advanced,
      authorization,
      blobRewraps,
      mutation: input,
      previousManifest,
      repairedRosterProfileBindings,
      rotationBaseline,
    });

    return {
      organizationId: contentKeyBundle.currentTargets.organizationId,
      result: await toDocumentLinkSetMutationResult({
        containerRekeys,
        contentKeyBundle,
        documentId: input.documentId,
        insertedUpdateIds,
        manifest,
        targetContainerPath: authorization.targetContainerPath,
      }),
    };
  } catch (error) {
    const mutationError = toMutationError(error);
    if (mutationError) {
      throw mutationError;
    }
    throw error;
  }
}

export async function runDocumentLinkSetMutationWorkflow(
  db: ApiDatabase,
  input: MutateDocumentLinkSetInput,
): Promise<DocumentLinkSetMutationWorkflowResult> {
  try {
    return await db.transaction(async (tx) => {
      const { organizationId, result } =
        await mutateDocumentLinkSetWithExecutor({
          documentId: input.documentId,
          eventType: input.eventType,
          executor: tx,
          fingerprint: input.fingerprint,
          request: input.request,
          userId: input.userId,
        });
      await assertOrganizationCanSync(tx, organizationId, input.userId);
      return result;
    });
  } catch (error) {
    const mutationError = toMutationError(error);
    if (mutationError) {
      throw mutationError;
    }
    throw error;
  }
}

async function prepareDocumentBlobRewraps(
  input: MutateDocumentLinkSetWithExecutorInput,
  body: Parameters<typeof normalizeDocumentAccessEventBody>[0],
) {
  const { blobRewraps } = normalizeDocumentAccessEventBody(body);
  await lockDocumentLinkBlobRewraps({
    documentId: input.documentId,
    executor: input.executor,
    rewraps: blobRewraps,
  });
  return blobRewraps;
}
