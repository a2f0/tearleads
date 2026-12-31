import type { DatabaseSession } from "@tearleads/api-shared/postgres";
import {
  computeDocumentContentKeyTargetHash,
  type DocumentContentKeyTarget,
} from "@tearleads/crypto";
import {
  DOCUMENT_SYNC_ERROR_CODES,
  type DocumentSyncErrorCode,
} from "@tearleads/validators/response";
import { resolveCurrentContainerKekTargetsWithPathsMapped } from "./containerKekTargets";
import { assertExpectedTargetHashCurrent } from "./contentKeyTargetPolicy";
import {
  type DocumentHeadWithLinks,
  getCurrentDocumentHeadsWithLinks,
  getCurrentDocumentHeadWithLinks,
} from "./manifests/accessManifestHeadReads";
import { storedDocumentHeadWithLinks } from "./manifests/accessManifestStore";

export class DocumentKekTargetError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409,
    readonly code?: DocumentSyncErrorCode | undefined,
  ) {
    super(message);
    this.name = "DocumentKekTargetError";
  }
}

export interface ResolvedDocumentKekTargets {
  /** `[root, ..., containerId]` for each linked container id. */
  readonly containerPaths: Readonly<Record<string, readonly string[]>>;
  readonly documentId: string;
  readonly organizationId: string;
  readonly linkSetEpoch: number;
  readonly linkSetManifestHash: string;
  readonly linkedContainerManifestHashes: readonly string[];
  readonly linkedContainerKeyEpochIds: readonly string[];
  readonly targets: readonly DocumentContentKeyTarget[];
  readonly documentKeyTargetHash: string;
}

/**
 * Targets a transaction already resolved under its locks, with the parent-edge
 * strictness it resolved them with. A later check in the same transaction
 * reuses them only when it asks for the same strictness.
 */
export interface DocumentKekTargetsRead {
  readonly allowHistoricalParentEpochs: boolean;
  readonly targets: ResolvedDocumentKekTargets;
}

interface AssertDocumentKekTargetsCurrentInput {
  readonly documentId: string;
  readonly expectedTargets?: readonly DocumentContentKeyTarget[];
  readonly expectedTargetHash?: string;
  readonly allowHistoricalParentEpochs?: boolean;
  /**
   * Resolve from the head and links this transaction's manifest store kept
   * for the document, when it kept any, in place of reading them back.
   */
  readonly useStoredLinkSetHead?: boolean | undefined;
}

/** A document's current link-set head and its linked container ids. */
export interface DocumentLinkSetFrontier {
  readonly documentId: string;
  readonly linkSetManifestHash: string;
  readonly linkedContainerIds: readonly string[];
}

type DocumentHeadRead = {
  readonly current: DocumentHeadWithLinks | null;
};

async function readDocumentLinkSetHead(
  documentId: string,
  executor: DatabaseSession,
  stored?: DocumentHeadRead,
) {
  const current = stored
    ? stored.current
    : await getCurrentDocumentHeadWithLinks(documentId, executor);
  if (!current) {
    throw new DocumentKekTargetError(
      "Document link-set manifest head missing",
      404,
    );
  }
  const linkedContainerIds = current.links.map((row) => row.containerId);
  if (linkedContainerIds.length === 0) {
    throw new DocumentKekTargetError(
      "Document link-set manifest has no linked containers",
      409,
    );
  }
  return { head: current.head, linkedContainerIds };
}

/**
 * The head and link ids alone, in one read: enough to authorize and to plan
 * locks. The KEK targets are resolved once the heads are locked.
 */
export async function readDocumentLinkSetFrontier(
  documentId: string,
  executor: DatabaseSession,
  stored?: DocumentHeadRead,
): Promise<DocumentLinkSetFrontier> {
  const { head, linkedContainerIds } = await readDocumentLinkSetHead(
    documentId,
    executor,
    stored,
  );
  return {
    documentId,
    linkSetManifestHash: head.manifestHash,
    linkedContainerIds,
  };
}

export async function resolveCurrentDocumentKekTargets(
  documentId: string,
  executor: DatabaseSession,
  allowHistoricalParentEpochs = false,
): Promise<ResolvedDocumentKekTargets> {
  return resolveDocumentKekTargets(
    documentId,
    executor,
    allowHistoricalParentEpochs,
  );
}

export type ResolvedDocumentKekTargetsResult =
  | { readonly status: "fulfilled"; readonly value: ResolvedDocumentKekTargets }
  | { readonly status: "rejected"; readonly reason: DocumentKekTargetError };

async function buildResolvedDocumentKekTargets(input: {
  readonly containerPaths: Readonly<Record<string, readonly string[]>>;
  readonly containerTargetById: ReadonlyMap<string, DocumentContentKeyTarget>;
  readonly documentId: string;
  readonly head: DocumentHeadWithLinks["head"];
  readonly linkedContainerIds: readonly string[];
}): Promise<ResolvedDocumentKekTargets> {
  const targets: DocumentContentKeyTarget[] = [];
  const docPaths: Record<string, readonly string[]> = {};
  for (const containerId of input.linkedContainerIds) {
    const target = input.containerTargetById.get(containerId);
    const path = input.containerPaths[containerId];
    if (!target || !path) {
      throw new DocumentKekTargetError(
        "Document KEK target is missing a linked container target",
        409,
      );
    }
    targets.push(target);
    docPaths[containerId] = path;
  }
  return {
    containerPaths: docPaths,
    documentId: input.documentId,
    organizationId: input.head.organizationId,
    linkSetEpoch: input.head.epoch,
    linkSetManifestHash: input.head.manifestHash,
    linkedContainerManifestHashes: targets.map(
      (target) => target.containerManifestHash,
    ),
    linkedContainerKeyEpochIds: targets.map(
      (target) => target.containerKeyEpochId,
    ),
    targets,
    documentKeyTargetHash: await computeDocumentContentKeyTargetHash(targets),
  };
}

async function resolveDocumentKekTargetsFallbackByDoc(
  validDocs: ReadonlyArray<{
    readonly documentId: string;
    readonly head: DocumentHeadWithLinks["head"];
    readonly linkedContainerIds: readonly string[];
  }>,
  headsByDocId: ReadonlyMap<string, DocumentHeadWithLinks>,
  executor: DatabaseSession,
  allowHistoricalParentEpochs: boolean,
  results: Map<string, ResolvedDocumentKekTargetsResult>,
): Promise<void> {
  for (const doc of validDocs) {
    try {
      results.set(doc.documentId, {
        status: "fulfilled",
        value: await resolveDocumentKekTargets(
          doc.documentId,
          executor,
          allowHistoricalParentEpochs,
          { current: headsByDocId.get(doc.documentId) ?? null },
        ),
      });
    } catch (docError) {
      if (docError instanceof DocumentKekTargetError) {
        results.set(doc.documentId, { reason: docError, status: "rejected" });
        continue;
      }
      throw docError;
    }
  }
}

/** The documents' heads with their links: held ones as given, the rest read. */
async function currentDocumentHeadsWithLinks(
  documentIds: readonly string[],
  executor: DatabaseSession,
  heldHeads: ReadonlyMap<string, DocumentHeadWithLinks> | undefined,
): Promise<Map<string, DocumentHeadWithLinks>> {
  const headsByDocId = await getCurrentDocumentHeadsWithLinks(
    documentIds.filter((documentId) => !heldHeads?.has(documentId)),
    executor,
  );
  for (const documentId of documentIds) {
    const held = heldHeads?.get(documentId);
    if (held) headsByDocId.set(documentId, held);
  }
  return headsByDocId;
}

/**
 * Resolves current KEK targets across multiple documents in one head read and
 * one container KEK target read, falling back per document when one linked
 * container is damaged so sibling documents stay unaffected.
 *
 * `heldHeads` are heads, with their links, that this transaction already
 * read for some of the documents in one statement each: those documents are
 * resolved from them, and only the others are read. A held head is what the
 * caller serves for the document, so its targets describe that same head.
 */
export async function resolveCurrentDocumentKekTargetsBatch(
  documentIds: readonly string[],
  executor: DatabaseSession,
  allowHistoricalParentEpochs = false,
  heldHeads?: ReadonlyMap<string, DocumentHeadWithLinks>,
): Promise<Map<string, ResolvedDocumentKekTargetsResult>> {
  const results = new Map<string, ResolvedDocumentKekTargetsResult>();
  if (documentIds.length === 0) return results;
  const headsByDocId = await currentDocumentHeadsWithLinks(
    documentIds,
    executor,
    heldHeads,
  );
  const validDocs: Array<{
    readonly documentId: string;
    readonly head: DocumentHeadWithLinks["head"];
    readonly linkedContainerIds: readonly string[];
  }> = [];
  for (const documentId of documentIds) {
    try {
      const { head, linkedContainerIds } = await readDocumentLinkSetHead(
        documentId,
        executor,
        { current: headsByDocId.get(documentId) ?? null },
      );
      validDocs.push({ documentId, head, linkedContainerIds });
    } catch (error) {
      if (!(error instanceof DocumentKekTargetError)) throw error;
      results.set(documentId, { reason: error, status: "rejected" });
    }
  }
  if (validDocs.length === 0) return results;
  const unionContainerIds = [
    ...new Set(validDocs.flatMap((doc) => doc.linkedContainerIds)),
  ];
  try {
    const { containerPaths, targetsById } =
      await resolveCurrentContainerKekTargetsWithPathsMapped(
        unionContainerIds,
        executor,
        (message, status, stale) =>
          new DocumentKekTargetError(
            message,
            status,
            stale ? DOCUMENT_SYNC_ERROR_CODES.stateStale : undefined,
          ),
        allowHistoricalParentEpochs,
      );
    for (const doc of validDocs) {
      results.set(doc.documentId, {
        status: "fulfilled",
        value: await buildResolvedDocumentKekTargets({
          ...doc,
          containerPaths,
          containerTargetById: targetsById,
        }),
      });
    }
  } catch (error) {
    if (!(error instanceof DocumentKekTargetError)) throw error;
    await resolveDocumentKekTargetsFallbackByDoc(
      validDocs,
      headsByDocId,
      executor,
      allowHistoricalParentEpochs,
      results,
    );
  }
  return results;
}

/**
 * The head and links this transaction's manifest store kept for the document
 * (`storedDocumentHeadWithLinks`), for a caller that asks for them. They are
 * looked up by transaction and document, never handed in, so a caller cannot
 * supply a link set of its own or one read in another transaction.
 */
function storedLinkSetHeadRead(
  input: AssertDocumentKekTargetsCurrentInput,
  executor: DatabaseSession,
): DocumentHeadRead | undefined {
  if (!input.useStoredLinkSetHead) return undefined;
  const current = storedDocumentHeadWithLinks(executor, input.documentId);
  return current && { current };
}

async function resolveDocumentKekTargets(
  documentId: string,
  executor: DatabaseSession,
  allowHistoricalParentEpochs: boolean,
  stored?: DocumentHeadRead,
): Promise<ResolvedDocumentKekTargets> {
  const { head: linkSetHead, linkedContainerIds } =
    await readDocumentLinkSetHead(documentId, executor, stored);

  const { containerPaths, targetsById: containerTargetById } =
    await resolveCurrentContainerKekTargetsWithPathsMapped(
      linkedContainerIds,
      executor,
      // A stale epoch or parent edge clears once the writer refetches its
      // projection and repairs the chain inline, so it must reach the client as
      // the coded stale state; an uncoded 409 reads as terminal (#2648).
      (message, status, stale) =>
        new DocumentKekTargetError(
          message,
          status,
          stale ? DOCUMENT_SYNC_ERROR_CODES.stateStale : undefined,
        ),
      allowHistoricalParentEpochs,
    );
  const targets: DocumentContentKeyTarget[] = [];

  for (const containerId of linkedContainerIds) {
    const target = containerTargetById.get(containerId);

    if (!target) {
      throw new DocumentKekTargetError(
        "Document KEK target is missing a linked container target",
        409,
      );
    }

    targets.push(target);
  }

  const documentKeyTargetHash =
    await computeDocumentContentKeyTargetHash(targets);

  return {
    containerPaths,
    documentId,
    organizationId: linkSetHead.organizationId,
    linkSetEpoch: linkSetHead.epoch,
    linkSetManifestHash: linkSetHead.manifestHash,
    linkedContainerManifestHashes: targets.map(
      (target) => target.containerManifestHash,
    ),
    linkedContainerKeyEpochIds: targets.map(
      (target) => target.containerKeyEpochId,
    ),
    targets,
    documentKeyTargetHash,
  };
}

function reusableTargets(
  input: AssertDocumentKekTargetsCurrentInput,
  resolved: DocumentKekTargetsRead | undefined,
): ResolvedDocumentKekTargets | undefined {
  return resolved !== undefined &&
    resolved.targets.documentId === input.documentId &&
    resolved.allowHistoricalParentEpochs ===
      (input.allowHistoricalParentEpochs ?? false)
    ? resolved.targets
    : undefined;
}

/**
 * Check the expected targets against the current ones. `resolved` lets a
 * caller that already resolved them in this transaction, under the locks that
 * keep them current, skip the second resolution.
 */
export async function assertDocumentKekTargetsCurrent(
  input: AssertDocumentKekTargetsCurrentInput,
  executor: DatabaseSession,
  resolved?: DocumentKekTargetsRead,
): Promise<ResolvedDocumentKekTargets> {
  const currentTargets =
    reusableTargets(input, resolved) ??
    (await resolveDocumentKekTargets(
      input.documentId,
      executor,
      input.allowHistoricalParentEpochs ?? false,
      storedLinkSetHeadRead(input, executor),
    ));
  await assertExpectedTargetHashCurrent({
    currentTargetHash: currentTargets.documentKeyTargetHash,
    expectedTargetHash: input.expectedTargetHash,
    expectedTargets: input.expectedTargets,
    computeTargetHash: computeDocumentContentKeyTargetHash,
    createRequiredError: () =>
      new DocumentKekTargetError(
        "Expected document KEK targets are required",
        409,
      ),
    createStaleError: () =>
      new DocumentKekTargetError(
        "Document KEK targets are stale",
        409,
        DOCUMENT_SYNC_ERROR_CODES.stateStale,
      ),
  });

  return currentTargets;
}
