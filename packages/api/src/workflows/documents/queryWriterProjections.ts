import type {
  ApiDatabase,
  DatabaseTransaction,
} from "@tearleads/api-shared/postgres";
import type {
  AccessManifestBundleWireResponse,
  DocumentWriterProjectionBatchItemInput,
  ProjectionPolicyEvidenceResponse,
} from "@tearleads/validators/response";
import { recordDocumentManifestObservationsInTransaction } from "../../access/write/documentManifestObservationStore";
import {
  type ContainerAccessProjectionResult,
  type ContainerWriterProjectionContext,
  createContainerWriterProjectionContext,
  resolveContainerAccessProjectionBatch,
} from "../containers/writerProjection";
import { prefetchVerifiedContainerKeyingPaths } from "../containers/writerProjection/keyingPrefetch";
import { flushVerificationMarkersAfterRead } from "../containers/writerProjection/verificationMarkers";
import { runPrincipalHistoryTransaction } from "../principals/history/principalHistoryTransaction";
import {
  type BatchOrgEvidenceAcc,
  loadBatchOrgPolicyEvidence,
  recordBatchOrgBundles,
} from "../principals/projection/batchOrgPolicyEvidence";
import { toDocumentBatchFailure } from "./documentBatchFailure";
import { loadObservedDocumentManifestBundle } from "./documentManifestBundle";
import {
  completeDocumentWriterProjection,
  type DocumentProjectionAccess,
  resolveDocumentProjectionAccess,
} from "./writerProjection";
import {
  prefetchDocumentContentKeys,
  prefetchDocumentKekTargets,
  prefetchDocumentProjectionHeads,
} from "./writerProjectionPrefetch";

async function resolveDocumentOrgPolicyEvidence(input: {
  readonly byOrg: ReadonlyMap<string, BatchOrgEvidenceAcc>;
  readonly items: DocumentWriterProjectionBatchItemInput[];
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<{
  readonly policyEvidenceByOrganization: Record<
    string,
    ProjectionPolicyEvidenceResponse
  >;
  readonly results: DocumentWriterProjectionBatchItemInput[];
}> {
  const { failedOrgs, policyEvidenceByOrganization } =
    await loadBatchOrgPolicyEvidence({
      byOrg: input.byOrg,
      objectKind: "document",
      tx: input.tx,
      userId: input.userId,
    });
  const results = input.items.map((item) => {
    if ("failure" in item) return item;
    const orgFailure = failedOrgs.get(item.organizationId);
    return orgFailure === undefined
      ? item
      : { documentId: item.documentId, failure: orgFailure };
  });
  return { policyEvidenceByOrganization, results };
}

type DocumentBatchFailure = Extract<
  DocumentWriterProjectionBatchItemInput,
  { readonly failure: unknown }
>;

interface AuthorizedDocumentBatchItem {
  readonly access: DocumentProjectionAccess;
  readonly documentId: string;
  readonly documentManifest: AccessManifestBundleWireResponse;
  readonly observed: boolean;
}

function documentBatchFailure(
  documentId: string,
  error: unknown,
): DocumentBatchFailure {
  const failure = toDocumentBatchFailure(error);
  if (!failure) throw error;
  return { documentId, failure };
}

/** Everything that can refuse a document before its content key is read. */
async function authorizeDocumentBatchItem(input: {
  readonly containerProjectionContext: ContainerWriterProjectionContext;
  readonly documentId: string;
  readonly readerAccessByContainerId: ReadonlyMap<
    string,
    ContainerAccessProjectionResult
  >;
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<AuthorizedDocumentBatchItem | DocumentBatchFailure> {
  const { containerProjectionContext, documentId, tx, userId } = input;
  try {
    const { bundle: documentManifest, observed } =
      await loadObservedDocumentManifestBundle(
        tx,
        documentId,
        userId,
        containerProjectionContext.verificationMarkers,
        containerProjectionContext.documentReads.headByDocumentId.get(
          documentId,
        ),
      );
    const access = await resolveDocumentProjectionAccess({
      containerProjectionContext,
      documentId,
      documentManifest,
      executor: tx,
      readerAccessByContainerId: input.readerAccessByContainerId,
      userId,
    });
    return { access, documentId, documentManifest, observed };
  } catch (error) {
    return documentBatchFailure(documentId, error);
  }
}

async function completeDocumentBatchItem(input: {
  readonly byOrg: Map<string, BatchOrgEvidenceAcc>;
  readonly containerProjectionContext: ContainerWriterProjectionContext;
  readonly item: AuthorizedDocumentBatchItem;
  readonly pendingObservations: Map<string, string>;
  readonly tx: DatabaseTransaction;
}): Promise<DocumentWriterProjectionBatchItemInput> {
  const { documentId } = input.item;
  try {
    const { organizationId, projection } =
      await completeDocumentWriterProjection({
        access: input.item.access,
        containerProjectionContext: input.containerProjectionContext,
        documentId,
        documentManifest: input.item.documentManifest,
        executor: input.tx,
      });
    if (!input.item.observed) {
      input.pendingObservations.set(
        documentId,
        projection.documentManifest.manifestHash,
      );
    }
    recordBatchOrgBundles(input.byOrg, organizationId, documentId, [
      projection.documentManifest,
      ...projection.documentManifestHistory,
      ...projection.documentManifestContainerPaths.flat(),
      ...projection.documentContainerManifestHistory,
      ...projection.authorizingContainerPaths.flatMap((path) => [
        ...path.path,
        ...path.containerKeks.flatMap((kek) => kek.containerManifestHistory),
      ]),
      ...(projection.linkedContainerPublicPaths?.flatMap(
        (entry) => entry.path,
      ) ?? []),
    ]);
    return { documentId, organizationId, projection };
  } catch (error) {
    return documentBatchFailure(documentId, error);
  }
}

/**
 * The requester's read access to every container the resolved link sets
 * name, decided once as the container route decides its batch, then the KEK
 * epochs and wraps of the paths it may read. A container whose access was
 * refused loads no key material, as before. An error that refuses one
 * document when its own walk meets it must not refuse the batch: then no
 * decision is kept, and every document resolves its containers itself.
 */
async function resolveLinkedContainerReaderAccess(
  context: ContainerWriterProjectionContext,
  tx: DatabaseTransaction,
  userId: string,
): Promise<Map<string, ContainerAccessProjectionResult>> {
  let accessByContainerId: Map<string, ContainerAccessProjectionResult>;
  try {
    accessByContainerId = await resolveContainerAccessProjectionBatch({
      containerIds: Array.from(
        context.documentReads.kekTargetsByDocumentId.values(),
        (result) =>
          result.status === "fulfilled"
            ? result.value.targets.map((target) => target.containerId)
            : [],
      ).flat(),
      context,
      executor: tx,
      minimumAccessLevel: "read",
      userId,
    });
  } catch (error) {
    if (toDocumentBatchFailure(error) === null) throw error;
    return new Map();
  }
  await prefetchVerifiedContainerKeyingPaths(
    context,
    Array.from(accessByContainerId.values(), (result) =>
      result.status === "fulfilled" ? result.value.verifiedPath : [],
    ).flat(),
  );
  return accessByContainerId;
}

/**
 * Resolves the batch in two passes over the documents, in request order. The
 * set reads before the first pass serve every document that has a head: its
 * manifest bundle, its KEK targets, and the requester's access to its linked
 * containers. Content keys and write dependencies are read between the
 * passes, only for the documents the first pass authorized, as the single
 * reads run only after authorization.
 */
async function resolveDocumentBatchItems(input: {
  readonly byOrg: Map<string, BatchOrgEvidenceAcc>;
  readonly containerProjectionContext: ContainerWriterProjectionContext;
  readonly documentIds: readonly string[];
  readonly pendingObservations: Map<string, string>;
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<DocumentWriterProjectionBatchItemInput[]> {
  const { containerProjectionContext, tx, userId } = input;
  await prefetchDocumentKekTargets(
    containerProjectionContext,
    tx,
    await prefetchDocumentProjectionHeads(
      containerProjectionContext,
      tx,
      input.documentIds,
      userId,
    ),
  );
  const readerAccessByContainerId = await resolveLinkedContainerReaderAccess(
    containerProjectionContext,
    tx,
    userId,
  );
  const authorized: Array<AuthorizedDocumentBatchItem | DocumentBatchFailure> =
    [];
  for (const documentId of input.documentIds) {
    authorized.push(
      await authorizeDocumentBatchItem({
        containerProjectionContext,
        documentId,
        readerAccessByContainerId,
        tx,
        userId,
      }),
    );
  }
  await prefetchDocumentContentKeys(
    containerProjectionContext,
    tx,
    authorized.flatMap((item) => ("failure" in item ? [] : [item.documentId])),
  );
  const items: DocumentWriterProjectionBatchItemInput[] = [];
  for (const item of authorized) {
    items.push(
      "failure" in item
        ? item
        : await completeDocumentBatchItem({
            byOrg: input.byOrg,
            containerProjectionContext,
            item,
            pendingObservations: input.pendingObservations,
            tx,
          }),
    );
  }
  return items;
}

export async function runQueryDocumentWriterProjectionsWorkflow(
  db: ApiDatabase,
  input: {
    readonly documentIds: readonly string[];
    readonly userId: string;
  },
): Promise<{
  readonly policyEvidenceByOrganization: Record<
    string,
    ProjectionPolicyEvidenceResponse
  >;
  readonly results: DocumentWriterProjectionBatchItemInput[];
}> {
  const { markers, policyEvidenceByOrganization, results } =
    await runPrincipalHistoryTransaction(db, async (tx) => {
      const containerProjectionContext =
        createContainerWriterProjectionContext(tx);
      const byOrg = new Map<string, BatchOrgEvidenceAcc>();
      const pendingObservations = new Map<string, string>();
      const rawItems = await resolveDocumentBatchItems({
        byOrg,
        containerProjectionContext,
        documentIds: input.documentIds,
        pendingObservations,
        tx,
        userId: input.userId,
      });

      const resolved = await resolveDocumentOrgPolicyEvidence({
        byOrg,
        items: rawItems,
        tx,
        userId: input.userId,
      });
      await recordDocumentManifestObservationsInTransaction(
        tx,
        resolved.results.flatMap((item) => {
          if ("failure" in item) return [];
          const manifestHash = pendingObservations.get(item.documentId);
          return manifestHash === undefined
            ? []
            : [
                {
                  documentId: item.documentId,
                  manifestHash,
                  userId: input.userId,
                },
              ];
        }),
      );
      return {
        markers: containerProjectionContext.verificationMarkers,
        ...resolved,
      };
    });
  await flushVerificationMarkersAfterRead(markers, db);
  return { policyEvidenceByOrganization, results };
}
