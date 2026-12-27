import { accessManifestDocumentLinkProjection } from "@tearleads/api-shared/schema";
import type { ContainerAccessLevel } from "@tearleads/crypto";
import { organizationRosterProfileContainerSystemSlot } from "@tearleads/crypto";
import type {
  ContainerDocumentHead,
  ContainerDocumentSummary,
  ListContainerDocumentsResponse,
  SyncWatermark,
} from "@tearleads/validators/response";
import { inArray } from "drizzle-orm";
import { z } from "zod";
import { uniqueSortedStrings } from "../../utils/array";
import type {
  ContainerAccessProjection,
  ContainerWriterProjectionContext,
} from "../../workflows/containers/writerProjection";
import {
  collectReferencedPrincipalsFromContainerAccess,
  KeyingReadAccessError,
  resolveReadableContainerAccess,
  resolveReadableContainerAccessBatch,
} from "../../workflows/keyingReadAccess";
import type { ApiServiceRuntime } from "../runtime";
import {
  type ContainerDocumentPage,
  selectContainerDocumentPage,
} from "./containerDocumentPage";
import {
  currentContainerDocumentsQuery,
  documentTombstonesQuery,
} from "./containerDocumentQueries";
import { discoveryCursor } from "./discoveryCursor";
import { readDiscoveryKey, readDiscoverySources } from "./discoverySnapshot";
import { normalizeSyncPageLimit, normalizeSyncWatermark } from "./syncPaging";
import { readSyncTimestamp, syncItemTimestamp } from "./syncTimestamp";
import { createContainerWriterProjectionContext } from "./writerProjection";

interface ListContainerDocumentsOptions {
  readonly discoveryKey?: string;
  readonly limit?: number | undefined;
  /** Shared only within a root-executor listing request. */
  readonly context?: ContainerWriterProjectionContext;
  readonly watermark?: SyncWatermark | null;
}

export class ListContainerDocumentsError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409,
  ) {
    super(message);
  }
}

async function requireReadableContainer(
  runtime: ApiServiceRuntime,
  containerId: string,
  userId: string,
  context?: ContainerWriterProjectionContext,
) {
  try {
    return await resolveReadableContainerAccess({
      containerId,
      ...(context ? { context } : {}),
      executor: runtime.db,
      userId,
    });
  } catch (error) {
    if (error instanceof KeyingReadAccessError) {
      throw new ListContainerDocumentsError(error.message, error.status);
    }
    throw error;
  }
}

const ACCESS_LEVEL_RANK: Record<ContainerAccessLevel, number> = {
  read: 1,
  write: 2,
  admin: 3,
};

function maxAccessLevel(
  current: ContainerAccessLevel | null,
  incoming: ContainerAccessLevel,
): ContainerAccessLevel {
  if (
    current === null ||
    ACCESS_LEVEL_RANK[incoming] > ACCESS_LEVEL_RANK[current]
  ) {
    return incoming;
  }

  return current;
}

async function resolveDocumentContainerAccessById(input: {
  readonly containerAccess: ContainerAccessProjection;
  readonly containerId: string;
  readonly context: ContainerWriterProjectionContext;
  readonly linkedContainerIdsByManifestHash: ReadonlyMap<
    string,
    readonly string[]
  >;
  readonly runtime: ApiServiceRuntime;
  readonly userId: string;
}): Promise<Map<string, ContainerAccessProjection>> {
  const accessByContainerId = new Map<string, ContainerAccessProjection>([
    [input.containerId, input.containerAccess],
  ]);
  const containerIds = Array.from(
    new Set(Array.from(input.linkedContainerIdsByManifestHash.values()).flat()),
  ).filter((containerId) => containerId !== input.containerId);
  if (containerIds.length === 0) {
    return accessByContainerId;
  }

  const accessResults = await resolveReadableContainerAccessBatch({
    containerIds,
    context: input.context,
    // The lane container's policies were verified by this request's gate.
    evidence: input.containerAccess.principalPolicies,
    executor: input.runtime.db,
    userId: input.userId,
  });

  for (const [containerId, result] of accessResults) {
    if (result.status === "fulfilled") {
      accessByContainerId.set(containerId, result.value);
      continue;
    }
    if (result.reason.status === 403 || result.reason.status === 404) {
      continue;
    }

    throw result.reason;
  }

  return accessByContainerId;
}

function documentAccessPaths(input: {
  readonly accessByContainerId: ReadonlyMap<string, ContainerAccessProjection>;
  readonly fallbackAccess: ContainerAccessProjection;
  readonly linkedContainerIds: readonly string[];
}): ContainerAccessProjection[] {
  const accessPaths = input.linkedContainerIds.flatMap((containerId) => {
    const access = input.accessByContainerId.get(containerId);
    return access ? [access] : [];
  });

  return accessPaths.length > 0 ? accessPaths : [input.fallbackAccess];
}

function effectiveDocumentAccessLevel(
  accessPaths: readonly ContainerAccessProjection[],
): ContainerAccessLevel {
  return (
    accessPaths.reduce<ContainerAccessLevel | null>(
      (current, accessPath) => maxAccessLevel(current, accessPath.accessLevel),
      null,
    ) ?? "read"
  );
}

const discoveryRow = z.object({
  discoveryOrder: z.string().transform(BigInt),
  id: z.string(),
  updatedAt: z.string().transform(readSyncTimestamp),
});
const removedDocumentRow = discoveryRow.transform(({ id, ...row }) => ({
  ...row,
  documentId: id,
}));
const currentDocumentRow = discoveryRow
  .extend({
    createdAt: z.string().transform((value) => new Date(value)),
    hasMissingBlobBytes: z.boolean(),
    manifestHash: z.string(),
    manifestEpoch: z.number().int(),
    updateCount: z.number().int().nonnegative(),
  })
  .transform(({ id, ...row }) => ({ ...row, documentId: id }));

async function loadLinkedContainerIdsByManifestHash(
  runtime: ApiServiceRuntime,
  manifestHashes: ReadonlyArray<string>,
) {
  const linkedContainerRows =
    manifestHashes.length === 0
      ? []
      : await runtime.db
          .select({
            containerId: accessManifestDocumentLinkProjection.containerId,
            manifestHash: accessManifestDocumentLinkProjection.manifestHash,
          })
          .from(accessManifestDocumentLinkProjection)
          .where(
            inArray(
              accessManifestDocumentLinkProjection.manifestHash,
              manifestHashes,
            ),
          );
  const linkedContainerIdsByManifestHash = new Map<string, string[]>();

  for (const manifestHash of manifestHashes) {
    linkedContainerIdsByManifestHash.set(manifestHash, []);
  }

  for (const row of linkedContainerRows) {
    linkedContainerIdsByManifestHash
      .get(row.manifestHash)
      ?.push(row.containerId);
  }

  for (const [
    manifestHash,
    linkedContainerIds,
  ] of linkedContainerIdsByManifestHash) {
    linkedContainerIdsByManifestHash.set(
      manifestHash,
      uniqueSortedStrings(linkedContainerIds),
    );
  }

  return linkedContainerIdsByManifestHash;
}

function listedTombstones(
  containerId: string,
  page: ContainerDocumentPage,
): ListContainerDocumentsResponse["tombstones"] {
  return page.tombstoneRows.map((row) => ({
    containerId,
    documentId: row.documentId,
    updatedAt: syncItemTimestamp(row.updatedAt),
  }));
}

async function buildListContainerDocumentsResponse(input: {
  readonly containerAccess: ContainerAccessProjection;
  readonly containerId: string;
  readonly context: ContainerWriterProjectionContext;
  readonly page: ContainerDocumentPage;
  readonly runtime: ApiServiceRuntime;
  readonly userId: string;
}): Promise<ListContainerDocumentsResponse> {
  const { page } = input;
  const linkedContainerIdsByManifestHash =
    await loadLinkedContainerIdsByManifestHash(
      input.runtime,
      page.documentRows.map((row) => row.manifestHash),
    );
  const accessByContainerId = await resolveDocumentContainerAccessById({
    containerAccess: input.containerAccess,
    containerId: input.containerId,
    context: input.context,
    linkedContainerIdsByManifestHash,
    runtime: input.runtime,
    userId: input.userId,
  });
  const items: ContainerDocumentSummary[] = page.documentRows.map(
    (documentRow) => {
      const linkedContainerIds =
        linkedContainerIdsByManifestHash.get(documentRow.manifestHash) ?? [];
      const accessPaths = documentAccessPaths({
        accessByContainerId,
        fallbackAccess: input.containerAccess,
        linkedContainerIds,
      });

      return {
        createdAt: documentRow.createdAt.toISOString(),
        currentAccessEpoch: documentRow.manifestEpoch,
        currentAccessStateHash: documentRow.manifestHash,
        effectiveAccessLevel: effectiveDocumentAccessLevel(accessPaths),
        ...(documentRow.hasMissingBlobBytes
          ? { hasMissingBlobBytes: true }
          : {}),
        id: documentRow.documentId,
        linkedContainerIds,
        referencedPrincipals:
          collectReferencedPrincipalsFromContainerAccess(accessPaths),
        updateCount: documentRow.updateCount,
        updatedAt: syncItemTimestamp(documentRow.updatedAt),
      };
    },
  );
  return {
    hasMore: page.hasMore,
    items,
    nextWatermark: page.nextWatermark,
    tombstones: listedTombstones(input.containerId, page),
  };
}

/**
 * One page of a lane, selected behind the readable-container gate: the rows
 * a caller may see, in discovery order, before anything is derived from
 * them. Every listing shape is built from this page, so each shows a row if
 * and only if the others do, and each seals the same cursor.
 */
async function readContainerDocumentPage(
  runtime: ApiServiceRuntime,
  containerId: string,
  userId: string,
  options: ListContainerDocumentsOptions,
) {
  const limit = normalizeSyncPageLimit(
    options.limit,
    () => new ListContainerDocumentsError("Invalid limit", 400),
  );
  const requestedWatermark = normalizeSyncWatermark(
    options.watermark,
    () => new ListContainerDocumentsError("Invalid watermark", 400),
  );

  const context: ContainerWriterProjectionContext = options.context ?? {
    ...createContainerWriterProjectionContext(runtime.db),
    principalPolicyByReference: new Map(),
  };
  const containerAccess = await requireReadableContainer(
    runtime,
    containerId,
    userId,
    context,
  );
  const containerState = containerAccess.verifiedPath.at(-1)?.state;
  // Container `admin` access (held by Admins group members and any explicit
  // root-level admin grant) is the authoritative listing gate, matching the
  // client SDK's `effectiveAccessLevel === "admin"` listing-coverage predicate.
  const includeRosterProfileDocuments =
    containerState !== undefined &&
    containerState.containerId === containerId &&
    containerState.systemSlot ===
      organizationRosterProfileContainerSystemSlot(
        containerState.organizationId,
      ) &&
    containerAccess.accessLevel === "admin";
  // Bind the cursor scope to whether bound roster profiles are included so a
  // watermark saved before this change or before promotion to `admin` replays
  // from the start instead of skipping previously withheld roster profiles.
  const cursor = discoveryCursor(
    options.discoveryKey ?? (await readDiscoveryKey(runtime)),
    [
      userId,
      includeRosterProfileDocuments ? "documents:roster-admin" : "documents",
      containerId,
    ],
    requestedWatermark,
  );
  const watermark = cursor.position;
  const query = {
    containerId,
    includeRosterProfileDocuments,
    limit,
    runtime,
    watermark,
  };
  const rows = await readDiscoverySources(
    runtime,
    currentContainerDocumentsQuery(query).getSQL(),
    documentTombstonesQuery(query).getSQL(),
  );
  const page = selectContainerDocumentPage({
    documentRows: rows.live.map((row) => currentDocumentRow.parse(row)),
    limit,
    tombstoneRows: rows.removed.map((row) => removedDocumentRow.parse(row)),
    watermark,
  });
  return {
    containerAccess,
    context,
    page,
    sealedWatermark: cursor.seal(page.nextWatermark, rows.publication),
  };
}

export async function listContainerDocuments(
  runtime: ApiServiceRuntime,
  containerId: string,
  userId: string,
  options: ListContainerDocumentsOptions = {},
): Promise<ListContainerDocumentsResponse> {
  const { containerAccess, context, page, sealedWatermark } =
    await readContainerDocumentPage(runtime, containerId, userId, options);
  const response = await buildListContainerDocumentsResponse({
    containerAccess,
    containerId,
    context,
    page,
    runtime,
    userId,
  });
  return { ...response, nextWatermark: sealedWatermark };
}

/** A `headsOnly` lane's page: `heads` beside empty `items`. */
type ContainerDocumentHeadsPage = ListContainerDocumentsResponse & {
  readonly heads: ContainerDocumentHead[];
};

/**
 * The same page as {@link listContainerDocuments}, each document reduced to
 * its head. A head names no linked container and no principal, so the link
 * projection is not read and no linked container's access is resolved: a
 * conflict on a path this lane does not report cannot fail it.
 */
export async function listContainerDocumentHeads(
  runtime: ApiServiceRuntime,
  containerId: string,
  userId: string,
  options: ListContainerDocumentsOptions = {},
): Promise<ContainerDocumentHeadsPage> {
  const { page, sealedWatermark } = await readContainerDocumentPage(
    runtime,
    containerId,
    userId,
    options,
  );
  return {
    hasMore: page.hasMore,
    heads: page.documentRows.map((documentRow) => ({
      currentAccessEpoch: documentRow.manifestEpoch,
      currentAccessStateHash: documentRow.manifestHash,
      ...(documentRow.hasMissingBlobBytes ? { hasMissingBlobBytes: true } : {}),
      id: documentRow.documentId,
      updateCount: documentRow.updateCount,
    })),
    items: [],
    nextWatermark: sealedWatermark,
    tombstones: listedTombstones(containerId, page),
  };
}
