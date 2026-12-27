import {
  type ContainerWriterProjectionResponse,
  type DocumentWriterProjectionResponse,
  encodeContainerWriterProjectionBatch,
  encodeDocumentWriterProjectionBatch,
  type HeldKekLevelDigest,
} from "@tearleads/validators/response";
import { HttpResponse, http, type JsonBodyType } from "msw";
import {
  createContainerWriterProjectionResponse,
  createDocumentWriterProjectionResponse,
} from "./apiClientTestFactories";
import {
  apiBaseUrl,
  type CapturedHttpCall,
  createDeferred,
  recordedRoute,
  server,
} from "./apiClientTestHarness";

export function createContainerProjectionFixture(
  id: string,
): ContainerWriterProjectionResponse {
  const base = createContainerWriterProjectionResponse();
  return {
    ...base,
    containerId: id,
    containerKeks: base.containerKeks.map((kek) => ({
      ...kek,
      accessManifestHash: `manifest-${id}`,
      containerId: id,
      keyEpoch: { ...kek.keyEpoch, containerId: id },
    })),
    path: base.path.map((entry) => ({
      ...entry,
      manifest: { objectId: id, objectKind: "container" },
      manifestHash: `manifest-${id}`,
      state: { containerId: id },
    })),
  };
}

export function createDocumentProjectionFixture(
  id: string,
  container: ContainerWriterProjectionResponse,
): DocumentWriterProjectionResponse {
  const base = createDocumentWriterProjectionResponse();
  return {
    ...base,
    authorizingContainerPaths: [container],
    contentKeyBundle: { ...base.contentKeyBundle, documentId: id },
    documentId: id,
    documentKekTargets: { ...base.documentKekTargets, documentId: id },
    documentManifest: {
      ...base.documentManifest,
      manifest: { objectId: id, objectKind: "document" },
      manifestHash: `doc-manifest-${id}`,
      state: { documentId: id },
    },
    policyEvidence: container.policyEvidence,
  };
}

export function encodeContainerProjectionBatchForIds(
  ids: readonly string[],
  byId: ReadonlyMap<string, ContainerWriterProjectionResponse>,
) {
  const firstId = ids[0];
  const first = firstId === undefined ? undefined : byId.get(firstId);
  if (!first) {
    throw new Error(`missing fixture ${firstId ?? "<empty>"}`);
  }
  return encodeContainerWriterProjectionBatch({
    policyEvidenceByOrganization: {
      [first.organizationId]: first.policyEvidence,
    },
    results: ids.map((id) => {
      const match = byId.get(id);
      if (!match) {
        throw new Error(`missing fixture ${id}`);
      }
      return { containerId: id, projection: match };
    }),
  });
}

export function encodeSingleContainerProjectionBatch(
  projection: ContainerWriterProjectionResponse,
  known?: ReadonlySet<string>,
  heldLevel?: HeldKekLevelDigest,
  heldDirectories?: ReadonlySet<string>,
) {
  const { policyEvidence, ...path } = projection;
  return encodeContainerWriterProjectionBatch({
    ...(heldDirectories === undefined ? {} : { heldDirectories }),
    ...(heldLevel === undefined ? {} : { heldLevel }),
    ...(known === undefined ? {} : { known }),
    policyEvidenceByOrganization: { [path.organizationId]: policyEvidence },
    results: [{ containerId: path.containerId, projection: path }],
  });
}

export function encodeSingleDocumentProjectionBatch(
  projection: DocumentWriterProjectionResponse,
  known?: ReadonlySet<string>,
  heldLevel?: HeldKekLevelDigest,
  heldDirectories?: ReadonlySet<string>,
) {
  const { policyEvidence, ...compact } = projection;
  const organizationId =
    compact.authorizingContainerPaths[0]?.organizationId ?? "organization-1";
  return encodeDocumentWriterProjectionBatch({
    ...(heldDirectories === undefined ? {} : { heldDirectories }),
    ...(heldLevel === undefined ? {} : { heldLevel }),
    ...(known === undefined ? {} : { known }),
    policyEvidenceByOrganization: { [organizationId]: policyEvidence },
    results: [
      {
        documentId: compact.documentId,
        organizationId,
        projection: compact,
      },
    ],
  });
}

interface WriterProjections {
  readonly container: ContainerWriterProjectionResponse;
  readonly document: DocumentWriterProjectionResponse;
}

type WriterProjectionKind = keyof WriterProjections;

const singleProjectionBatchEncoders: {
  readonly [K in WriterProjectionKind]: (
    projection: WriterProjections[K],
  ) => JsonBodyType;
} = {
  container: encodeSingleContainerProjectionBatch,
  document: encodeSingleDocumentProjectionBatch,
};

/** A projection to encode as the query's batch answer, or a raw response. */
export type ProjectionReply<P> = P | (() => Response);

function projectionResponse<K extends WriterProjectionKind>(
  kind: K,
  reply: ProjectionReply<WriterProjections[K]>,
): Response {
  return typeof reply === "function"
    ? reply()
    : HttpResponse.json(singleProjectionBatchEncoders[kind](reply));
}

/** Records each `kind` writer-projection query into `calls`, answering `reply`. */
export function projectionQueryRoute<K extends WriterProjectionKind>(
  kind: K,
  calls: CapturedHttpCall[],
  reply: ProjectionReply<WriterProjections[K]>,
) {
  return recordedRoute(
    "post",
    `/${kind}s/writer-projections/query`,
    calls,
    () => projectionResponse(kind, reply),
  );
}

/** A writer-projection query route that holds its first request open. */
interface HeldProjectionQuery {
  /** Every request the route received, in arrival order. */
  readonly calls: CapturedHttpCall[];
  /** Resolves once the first request has arrived. */
  readonly started: Promise<void>;
  /** Lets the held first request answer. */
  readonly release: () => void;
}

/**
 * Serves the `kind` writer-projection query, recording every request. The
 * first request answers `first` once released; later ones answer `rest`.
 */
export function holdProjectionQuery<K extends WriterProjectionKind>(
  kind: K,
  first: ProjectionReply<WriterProjections[K]>,
  rest = first,
): HeldProjectionQuery {
  const calls: CapturedHttpCall[] = [];
  const started = createDeferred<void>();
  const released = createDeferred<void>();
  server.use(
    recordedRoute(
      "post",
      `/${kind}s/writer-projections/query`,
      calls,
      async () => {
        if (calls.length > 1) return projectionResponse(kind, rest);
        started.resolve();
        await released.promise;
        return projectionResponse(kind, first);
      },
    ),
  );
  return { calls, release: () => released.resolve(), started: started.promise };
}

const writerProjectionBatchIdFields = {
  container: "containerIds",
  document: "documentIds",
} as const;

function serveProjectionBatchQuery<K extends WriterProjectionKind>(
  kind: K,
  handle: (ids: readonly string[]) => Response,
) {
  server.use(
    http.post(
      `${apiBaseUrl}/${kind}s/writer-projections/query`,
      async ({ request }) => {
        const body = (await request.json()) as Record<string, string[]>;
        return handle(body[writerProjectionBatchIdFields[kind]] ?? []);
      },
    ),
  );
}

/**
 * Returns a malformed 200 for multi-item batch queries and serves matching
 * 1-item fallback queries from `byId`, recording each single-item fallback id.
 */
export function serveMalformedProjectionBatchWithSingleFallback<
  K extends WriterProjectionKind,
>(
  kind: K,
  byId: ReadonlyMap<string, WriterProjections[K]>,
  onSingle: (id: string) => void,
) {
  serveProjectionBatchQuery(kind, (ids) => {
    if (ids.length > 1) {
      return HttpResponse.json({ malformed: true }, { status: 200 });
    }
    const id = ids[0] ?? "";
    onSingle(id);
    const match = byId.get(id);
    if (!match) {
      return HttpResponse.json({ error: "missing" }, { status: 404 });
    }
    return HttpResponse.json(singleProjectionBatchEncoders[kind](match));
  });
}

/**
 * Serves a fixed HTTP error status for `kind` writer-projection batch queries,
 * notifying `onSingle` if any 1-item fallback request is sent.
 */
export function serveProjectionBatchStatus<K extends WriterProjectionKind>(
  kind: K,
  status: number,
  error: string,
  onSingle: (id: string) => void,
) {
  serveProjectionBatchQuery(kind, (ids) => {
    if (ids.length === 1) {
      onSingle(ids[0] ?? "");
    }
    return HttpResponse.json({ error }, { status });
  });
}

const writerProjectionCaches = {
  container: "containerWriterProjectionRequestsByContainerId",
  document: "documentWriterProjectionRequestsByDocumentId",
} as const;

/**
 * Installs `entry` straight into a client's private writer-projection cache,
 * as a read racing the one under test would.
 */
export function seedWriterProjectionCache<K extends WriterProjectionKind>(
  client: object,
  kind: K,
  id: string,
  entry: Promise<WriterProjections[K] | null>,
): void {
  (
    client as unknown as {
      context: Record<
        (typeof writerProjectionCaches)[K],
        Map<string, Promise<WriterProjections[K] | null>>
      >;
    }
  ).context[writerProjectionCaches[kind]].set(id, entry);
}
