import {
  type ContainerWriterProjectionResponse,
  type DocumentWriterProjectionResponse,
  encodeContainerWriterProjectionBatch,
  encodeDocumentWriterProjectionBatch,
  type HeldKekLevelDigest,
} from "@tearleads/validators/response";
import { HttpResponse, type JsonBodyType } from "msw";
import {
  type CapturedHttpCall,
  createDeferred,
  recordedRoute,
  server,
} from "./apiClientTestHarness";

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
