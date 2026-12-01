import {
  type JsonOperation,
  queryContainerWriterProjectionsOperation,
  queryDocumentWriterProjectionsOperation,
} from "@tearleads/validators/operation";
import type { KnownProjectionCitationsRequest } from "@tearleads/validators/request";
import {
  type DecodedContainerWriterProjectionBatchItem,
  type DecodedDocumentWriterProjectionBatchItem,
  decodeContainerWriterProjectionBatch,
  decodeDocumentWriterProjectionBatch,
  type HeldProjectionCitations,
  type WriterProjectionListing,
  type WriterProjectionTarget,
} from "@tearleads/validators/response";
import type { ApiRequestRuntime } from "./apiRequestRuntime";
import { principalHistoryRequest } from "./principalHistoryRequest";
import { PrincipalHistoryRequestContext } from "./principalHistoryRequestContext";
import {
  containerWriterProjectionsBatch,
  documentWriterProjectionsBatch,
} from "./routes/writerProjections";
import type { RequestResult, RequestResultOptions } from "./types";
import {
  heldManifestCitationsBatch,
  type VerifiedManifestCitations,
} from "./verifiedManifestCitations";

const NO_CITATIONS: HeldProjectionCitations = {
  bundles: new Map(),
  directories: new Map(),
  kekLevels: new Map(),
};

function toKnownCitationsBody(
  held: HeldProjectionCitations,
): KnownProjectionCitationsRequest | undefined {
  if (held.bundles.size + held.kekLevels.size + held.directories.size === 0) {
    return undefined;
  }
  return {
    ...(held.directories.size > 0
      ? { directories: [...held.directories.keys()] }
      : {}),
    ...(held.kekLevels.size > 0
      ? { kekLevels: [...held.kekLevels.keys()] }
      : {}),
    ...(held.bundles.size > 0 ? { manifests: [...held.bundles.keys()] } : {}),
  };
}

async function runCitedBatchRead<T>(
  runtime: ApiRequestRuntime,
  citations: VerifiedManifestCitations | null,
  spec: {
    readonly buildBody: (
      knownCitations: KnownProjectionCitationsRequest | undefined,
    ) => string;
    readonly decode: (value: unknown, held: HeldProjectionCitations) => unknown;
    readonly operation: JsonOperation;
    readonly path: string;
    readonly targets: readonly WriterProjectionTarget[];
    readonly validator: (value: unknown) => value is T;
  },
  options: RequestResultOptions,
): Promise<RequestResult<T>> {
  const context = new PrincipalHistoryRequestContext(
    runtime,
    "POST",
    spec.path,
    options,
    undefined,
    true,
  );
  const held =
    options.headers !== undefined
      ? NO_CITATIONS
      : await heldManifestCitationsBatch(
          citations,
          spec.targets,
          options.signal,
        );

  const send = (
    activeHeld: HeldProjectionCitations,
    activeContext: PrincipalHistoryRequestContext,
  ) =>
    principalHistoryRequest(runtime, {
      body: spec.buildBody(toKnownCitationsBody(activeHeld)),
      context: activeContext,
      decode: (value) => spec.decode(value, activeHeld),
      method: "POST",
      operation: spec.operation,
      path: spec.path,
      validator: spec.validator,
    });

  if (held.bundles.size + held.kekLevels.size + held.directories.size === 0) {
    return send(held, context);
  }
  const hinted = await send(
    held,
    context.derive({ ...options, reportErrors: false }),
  );
  if (hinted.ok) return hinted;
  if (hinted.kind !== "shape") {
    if (options.reportErrors !== false) hinted.report();
    return hinted;
  }
  return send(NO_CITATIONS, context.derive(options));
}

export interface ContainerBatchTarget {
  readonly id: string;
  readonly listing?: WriterProjectionListing | undefined;
}

export function citedContainerProjectionBatchRead(
  runtime: ApiRequestRuntime,
  citations: VerifiedManifestCitations | null,
  input: {
    readonly includeMetadataDocument?: boolean | undefined;
    readonly targets: readonly ContainerBatchTarget[];
  },
  options: RequestResultOptions = {},
): Promise<
  RequestResult<readonly DecodedContainerWriterProjectionBatchItem[]>
> {
  const containerIds = input.targets.map((target) => target.id);
  return runCitedBatchRead(
    runtime,
    citations,
    {
      buildBody: (knownCitations) =>
        JSON.stringify({
          containerIds,
          ...(input.includeMetadataDocument
            ? { includeMetadataDocument: true }
            : {}),
          ...(knownCitations ? { knownCitations } : {}),
        }),
      decode: (value, held) =>
        decodeContainerWriterProjectionBatch(
          value,
          held.bundles,
          held.kekLevels,
          held.directories,
        ),
      operation: queryContainerWriterProjectionsOperation,
      path: containerWriterProjectionsBatch.path,
      targets: input.targets.map((t) => ({
        id: t.id,
        kind: "container" as const,
        listing: t.listing,
      })),
      validator: containerWriterProjectionsBatch.isResponseFor(containerIds),
    },
    options,
  );
}

export function citedDocumentProjectionBatchRead(
  runtime: ApiRequestRuntime,
  citations: VerifiedManifestCitations | null,
  documentIds: readonly string[],
  options: RequestResultOptions = {},
): Promise<RequestResult<readonly DecodedDocumentWriterProjectionBatchItem[]>> {
  return runCitedBatchRead(
    runtime,
    citations,
    {
      buildBody: (knownCitations) =>
        JSON.stringify({
          documentIds,
          ...(knownCitations ? { knownCitations } : {}),
        }),
      decode: (value, held) =>
        decodeDocumentWriterProjectionBatch(
          value,
          held.bundles,
          held.kekLevels,
          held.directories,
        ),
      operation: queryDocumentWriterProjectionsOperation,
      path: documentWriterProjectionsBatch.path,
      targets: documentIds.map((id) => ({ id, kind: "document" as const })),
      validator: documentWriterProjectionsBatch.isResponseFor(documentIds),
    },
    options,
  );
}
