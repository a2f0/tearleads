import type { DatabaseTransaction } from "@tearleads/api-shared/postgres";
import type { PrincipalPolicyAuthorization } from "@tearleads/crypto";
import type { DocumentPullQueryItem } from "@tearleads/validators/request";
import {
  DOCUMENT_NOT_FOUND_ERROR_CODE,
  DOCUMENT_SYNC_ERROR_CODES,
  type DocumentPullBatchFailure,
  ORGANIZATION_TWO_FACTOR_ERROR_CODES,
} from "@tearleads/validators/response";
import {
  getCurrentAccessManifestHeads,
  lockAccessManifestHeadRows,
  type StoredAccessManifestHead,
} from "../../../access/read/accessManifestStore";
import {
  type DocumentHeadWithLinks,
  type DocumentKekTargetsRead,
  type DocumentLinkSetFrontier,
  getDocumentsWithCurrentHeadsAndLinks,
  readDocumentLinkSetFrontier,
  resolveCurrentDocumentKekTargetsBatch,
} from "../../../access/read/documentKekTargets";
import {
  getCurrentPrincipalHeadsFor,
  principalCurrentStateKey,
} from "../../../access/read/principalStateStore";
import { isMinLsnSatisfied } from "../../../documents/commitLsn";
import { uniqueSortedStrings } from "../../../utils/array";
import { OrganizationTwoFactorRequiredError } from "../../../utils/requestTwoFactorStanding";
import {
  assertDocumentSyncBillingAllowed,
  OrganizationSyncDisabledError,
} from "../../billing/organizationSyncEligibility";
import { loadLiveContainerOrganizations } from "../../containers/liveContainerRows";
import {
  type ContainerAccessProjectionResult,
  type ContainerWriterProjectionContext,
  createContainerWriterProjectionContext,
  resolveContainerAccessProjectionBatch,
} from "../../containers/writerProjection";
import { assertSignerFingerprintCurrent } from "../../signerPublicKey";
import {
  buildDocumentSyncErrorBody,
  DocumentMutationError,
  documentNotFound,
  documentSyncStateStale,
  toMutationError,
} from "./errors";
import {
  ensureCurrentDocumentAccess,
  type VerifiedDocumentAccessResult,
} from "./syncAccess";

export interface AuthorizedPullItem {
  readonly documentId: string;
  readonly item: DocumentPullQueryItem;
  readonly lockedTargets: DocumentKekTargetsRead;
}

interface PrelockAuthorizedPullItem {
  readonly documentId: string;
  readonly frontier: DocumentLinkSetFrontier;
  readonly item: DocumentPullQueryItem;
  readonly prelockAccess: VerifiedDocumentAccessResult;
  /** The head and links `frontier` was read from, before any lock. */
  readonly prelockHead: DocumentHeadWithLinks;
}

function toDocumentPullBatchFailure(
  error: unknown,
): DocumentPullBatchFailure | null {
  if (error instanceof OrganizationSyncDisabledError) {
    return {
      body: {
        error: error.message,
        organizationId: error.organizationId,
        reason: error.reason,
      },
      status: 402,
    };
  }
  if (error instanceof OrganizationTwoFactorRequiredError) {
    return {
      body: {
        code: ORGANIZATION_TWO_FACTOR_ERROR_CODES.required,
        error: error.message,
        organizationId: error.organizationId,
      },
      status: 403,
    };
  }
  const mutErr = toMutationError(error);
  if (!mutErr) return null;
  if (mutErr.status === 503) throw mutErr;
  if (mutErr.status === 409) {
    return {
      body: buildDocumentSyncErrorBody({
        code: mutErr.code,
        details: mutErr.details,
        error: mutErr.message,
      }),
      status: 409,
    };
  }
  if (mutErr.status === 404 && mutErr.code === DOCUMENT_NOT_FOUND_ERROR_CODE) {
    return { body: { code: mutErr.code, error: mutErr.message }, status: 404 };
  }
  if (mutErr.status === 404) {
    return {
      body: { code: DOCUMENT_SYNC_ERROR_CODES.conflict, error: mutErr.message },
      status: 409,
    };
  }
  return { body: { error: mutErr.message }, status: mutErr.status };
}

export function requireDocumentPullBatchFailure(
  error: unknown,
): DocumentPullBatchFailure {
  const failure = toDocumentPullBatchFailure(error);
  if (!failure) throw error;
  return failure;
}

function selectPrelockDocumentAccess(
  containerIds: readonly string[],
  accessByContainerId: ReadonlyMap<string, ContainerAccessProjectionResult>,
  context: ContainerWriterProjectionContext,
):
  | { readonly ok: true; readonly value: VerifiedDocumentAccessResult }
  | { readonly failure: DocumentPullBatchFailure; readonly ok: false } {
  for (const containerId of new Set(containerIds)) {
    const res = accessByContainerId.get(containerId);
    if (!res) continue;
    if (res.status === "fulfilled") {
      return { ok: true, value: { access: res.value, context } };
    }
    if (res.reason.status === 403) continue;
    return {
      failure: requireDocumentPullBatchFailure(res.reason),
      ok: false,
    };
  }
  return {
    failure: { body: { error: "Forbidden" }, status: 403 },
    ok: false,
  };
}

async function authorizePrelockPullItems(input: {
  readonly failures: Map<string, DocumentPullBatchFailure>;
  readonly items: readonly DocumentPullQueryItem[];
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<PrelockAuthorizedPullItem[]> {
  const docsById = await getDocumentsWithCurrentHeadsAndLinks(
    input.items.map((item) => item.documentId),
    input.tx,
  );
  const withFrontiers: Array<{
    readonly frontier: DocumentLinkSetFrontier;
    readonly item: DocumentPullQueryItem;
    readonly prelockHead: DocumentHeadWithLinks;
  }> = [];
  for (const item of input.items) {
    const stored = docsById.get(item.documentId);
    if (!stored?.exists) {
      input.failures.set(
        item.documentId,
        requireDocumentPullBatchFailure(documentNotFound()),
      );
      continue;
    }
    try {
      const frontier = await readDocumentLinkSetFrontier(
        item.documentId,
        input.tx,
        stored,
      );
      // The frontier read above refuses a document without a head.
      if (stored.current) {
        withFrontiers.push({ frontier, item, prelockHead: stored.current });
      }
    } catch (error) {
      input.failures.set(
        item.documentId,
        requireDocumentPullBatchFailure(error),
      );
    }
  }
  if (withFrontiers.length === 0) return [];
  const context = createContainerWriterProjectionContext(input.tx);
  const accessByContainerId = await resolveContainerAccessProjectionBatch({
    containerIds: withFrontiers.flatMap(
      (entry) => entry.frontier.linkedContainerIds,
    ),
    context,
    executor: input.tx,
    minimumAccessLevel: "read",
    userId: input.userId,
  });
  const authorized: PrelockAuthorizedPullItem[] = [];
  for (const { frontier, item, prelockHead } of withFrontiers) {
    const selected = selectPrelockDocumentAccess(
      frontier.linkedContainerIds,
      accessByContainerId,
      context,
    );
    if (!selected.ok) {
      input.failures.set(item.documentId, selected.failure);
      continue;
    }
    authorized.push({
      documentId: item.documentId,
      frontier,
      item,
      prelockAccess: selected.value,
      prelockHead,
    });
  }
  return authorized;
}

/**
 * The head and links of every document whose locked head is still the
 * manifest read before the lock. The locked row cannot move until this
 * transaction ends. A manifest's link rows are written from its link set in
 * the transaction that stores it, a replay rewrites the same rows, and the
 * only other deletes (a purge of the document or of its organization)
 * delete this head row in the same transaction, which the shared lock
 * excludes. So the links read before the lock are the locked head's links,
 * and reading them again would return the same rows. A document whose head
 * moved, or has none, is absent and is read again.
 */
function lockedLinkSetHeads(
  prelock: readonly PrelockAuthorizedPullItem[],
  lockedHeads: readonly StoredAccessManifestHead[],
): Map<string, DocumentHeadWithLinks> {
  const lockedByDocumentId = new Map(
    lockedHeads.map((head) => [head.objectId, head]),
  );
  const held = new Map<string, DocumentHeadWithLinks>();
  for (const { documentId, prelockHead } of prelock) {
    const head = lockedByDocumentId.get(documentId);
    if (head?.manifestHash === prelockHead.head.manifestHash) {
      held.set(documentId, { head, links: prelockHead.links });
    }
  }
  return held;
}

async function verifyBatchPrelockPathsStillCurrent(
  tx: DatabaseTransaction,
  items: readonly PrelockAuthorizedPullItem[],
): Promise<Set<string>> {
  const containerIds = uniqueSortedStrings(
    items.flatMap((entry) =>
      entry.prelockAccess.access.verifiedPath.map((m) => m.state.containerId),
    ),
  );
  const policiesByKey = new Map<string, PrincipalPolicyAuthorization>();
  for (const entry of items) {
    for (const policy of entry.prelockAccess.access.principalPolicies) {
      policiesByKey.set(principalCurrentStateKey(policy), policy);
    }
  }
  const currentHeads = await getCurrentAccessManifestHeads(
    "container",
    containerIds,
    tx,
  );
  const liveOrgs = await loadLiveContainerOrganizations(tx, containerIds);
  const unionPolicies = [...policiesByKey.values()];
  const currentPrincipals =
    unionPolicies.length > 0
      ? await getCurrentPrincipalHeadsFor(unionPolicies, tx)
      : new Map();
  const stillCurrentDocIds = new Set<string>();
  for (const entry of items) {
    const { principalPolicies, verifiedPath } = entry.prelockAccess.access;
    const pathOk = verifiedPath.every(
      (m) =>
        currentHeads.get(m.state.containerId)?.manifestHash ===
          m.manifestHash &&
        liveOrgs.get(m.state.containerId) === m.state.organizationId,
    );
    const principalsOk = principalPolicies.every((p) => {
      const head = currentPrincipals.get(principalCurrentStateKey(p));
      return (
        head !== undefined &&
        head.version === p.version &&
        head.stateHash === p.stateHash
      );
    });
    if (pathOk && principalsOk) stillCurrentDocIds.add(entry.documentId);
  }
  return stillCurrentDocIds;
}

async function filterBillingEligibleItems(
  tx: DatabaseTransaction,
  items: readonly AuthorizedPullItem[],
  userId: string,
  failures: Map<string, DocumentPullBatchFailure>,
): Promise<AuthorizedPullItem[]> {
  const orgFailureById = new Map<string, DocumentPullBatchFailure | null>();
  for (const orgId of new Set(
    items.map((entry) => entry.lockedTargets.targets.organizationId),
  )) {
    try {
      await assertDocumentSyncBillingAllowed(tx, {
        organizationId: orgId,
        requireWriteEntitlement: false,
        userId,
      });
      orgFailureById.set(orgId, null);
    } catch (error) {
      orgFailureById.set(orgId, requireDocumentPullBatchFailure(error));
    }
  }
  const eligible: AuthorizedPullItem[] = [];
  for (const entry of items) {
    const failure = orgFailureById.get(
      entry.lockedTargets.targets.organizationId,
    );
    if (failure) {
      failures.set(entry.documentId, failure);
      continue;
    }
    eligible.push(entry);
  }
  return eligible;
}

async function collectPostLockAuthorizedItems(input: {
  readonly failures: Map<string, DocumentPullBatchFailure>;
  readonly prelock: readonly PrelockAuthorizedPullItem[];
  readonly stillCurrentDocIds: ReadonlySet<string>;
  readonly targetsByDocId: Awaited<
    ReturnType<typeof resolveCurrentDocumentKekTargetsBatch>
  >;
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<AuthorizedPullItem[]> {
  const postLock: AuthorizedPullItem[] = [];
  for (const entry of input.prelock) {
    const targetRes = input.targetsByDocId.get(entry.documentId);
    if (!targetRes || targetRes.status === "rejected") {
      input.failures.set(
        entry.documentId,
        requireDocumentPullBatchFailure(
          targetRes?.reason ??
            new DocumentMutationError("Document KEK targets missing", 409),
        ),
      );
      continue;
    }
    const targets = targetRes.value;
    if (targets.linkSetManifestHash !== entry.frontier.linkSetManifestHash) {
      input.failures.set(
        entry.documentId,
        requireDocumentPullBatchFailure(
          documentSyncStateStale(
            "Document manifest changed while freezing the pull watermark",
          ),
        ),
      );
      continue;
    }
    if (!input.stillCurrentDocIds.has(entry.documentId)) {
      try {
        await ensureCurrentDocumentAccess({
          containerIds: targets.targets.map((target) => target.containerId),
          executor: input.tx,
          minimumAccessLevel: "read",
          userId: input.userId,
        });
      } catch (error) {
        input.failures.set(
          entry.documentId,
          requireDocumentPullBatchFailure(error),
        );
        continue;
      }
    }
    postLock.push({
      documentId: entry.documentId,
      item: entry.item,
      lockedTargets: { allowHistoricalParentEpochs: true, targets },
    });
  }
  return postLock;
}

async function filterSatisfiedMinLsnItems(
  tx: DatabaseTransaction,
  prelock: readonly PrelockAuthorizedPullItem[],
  deferredDocIds: Set<string>,
  hasPriorFailures: boolean,
): Promise<PrelockAuthorizedPullItem[]> {
  const satisfiedByLsn = new Map<string, boolean>();
  for (const entry of prelock) {
    const { minLsn } = entry.item;
    if (minLsn !== undefined && !satisfiedByLsn.has(minLsn)) {
      satisfiedByLsn.set(minLsn, await isMinLsnSatisfied(tx, minLsn));
    }
  }
  const ready: PrelockAuthorizedPullItem[] = [];
  for (const entry of prelock) {
    const { minLsn } = entry.item;
    if (minLsn !== undefined && satisfiedByLsn.get(minLsn) === false) {
      deferredDocIds.add(entry.documentId);
      continue;
    }
    ready.push(entry);
  }
  if (ready.length === 0 && !hasPriorFailures && deferredDocIds.size > 0) {
    throw new DocumentMutationError(
      "Requested minimum commit LSN has not been reached",
      503,
    );
  }
  return ready;
}

export async function lockAndAuthorizeDocumentPullBatch(input: {
  readonly deferredDocIds: Set<string>;
  readonly failures: Map<string, DocumentPullBatchFailure>;
  readonly fingerprint: string;
  readonly items: readonly DocumentPullQueryItem[];
  readonly tx: DatabaseTransaction;
  readonly userId: string;
}): Promise<AuthorizedPullItem[]> {
  try {
    await assertSignerFingerprintCurrent(input.tx, {
      error: (message, status) => new DocumentMutationError(message, status),
      fingerprint: input.fingerprint,
      userId: input.userId,
    });
  } catch (error) {
    const failure = requireDocumentPullBatchFailure(error);
    for (const item of input.items) {
      input.failures.set(item.documentId, failure);
    }
    return [];
  }
  const prelockAll = await authorizePrelockPullItems(input);
  if (prelockAll.length === 0) return [];
  const prelock = await filterSatisfiedMinLsnItems(
    input.tx,
    prelockAll,
    input.deferredDocIds,
    input.failures.size > 0,
  );
  if (prelock.length === 0) return [];
  const sortedDocIds = uniqueSortedStrings(
    prelock.map((entry) => entry.documentId),
  );
  const lockedHeads = await lockAccessManifestHeadRows(
    "document",
    sortedDocIds,
    input.tx,
    "share",
  );
  const targetsByDocId = await resolveCurrentDocumentKekTargetsBatch(
    sortedDocIds,
    input.tx,
    true,
    lockedLinkSetHeads(prelock, lockedHeads),
  );
  const stillCurrentDocIds = await verifyBatchPrelockPathsStillCurrent(
    input.tx,
    prelock,
  );
  const postLock = await collectPostLockAuthorizedItems({
    failures: input.failures,
    prelock,
    stillCurrentDocIds,
    targetsByDocId,
    tx: input.tx,
    userId: input.userId,
  });
  if (postLock.length === 0) return [];
  return filterBillingEligibleItems(
    input.tx,
    postLock,
    input.userId,
    input.failures,
  );
}
