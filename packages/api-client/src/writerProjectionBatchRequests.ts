import {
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

export interface ContainerBatchTarget {
  readonly id: string;
  readonly listing?: WriterProjectionListing | undefined;
}

export async function citedContainerProjectionBatchRead(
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
  const path = containerWriterProjectionsBatch.path;
  const validator = containerWriterProjectionsBatch.isResponseFor(containerIds);
  const context = new PrincipalHistoryRequestContext(
    runtime,
    "POST",
    path,
    options,
    undefined,
    true,
  );
  const held =
    options.headers !== undefined
      ? NO_CITATIONS
      : await heldManifestCitationsBatch(
          citations,
          input.targets.map((t) => ({
            id: t.id,
            kind: "container" as const,
            listing: t.listing,
          })),
          options.signal,
        );

  const send = (
    activeHeld: HeldProjectionCitations,
    activeContext: PrincipalHistoryRequestContext,
  ) => {
    const knownCitations = toKnownCitationsBody(activeHeld);
    return principalHistoryRequest(runtime, {
      body: JSON.stringify({
        containerIds,
        ...(input.includeMetadataDocument
          ? { includeMetadataDocument: true }
          : {}),
        ...(knownCitations ? { knownCitations } : {}),
      }),
      context: activeContext,
      decode: (value) =>
        decodeContainerWriterProjectionBatch(
          value,
          activeHeld.bundles,
          activeHeld.kekLevels,
          activeHeld.directories,
        ),
      method: "POST",
      operation: queryContainerWriterProjectionsOperation,
      path,
      validator,
    });
  };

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

export async function citedDocumentProjectionBatchRead(
  runtime: ApiRequestRuntime,
  citations: VerifiedManifestCitations | null,
  documentIds: readonly string[],
  options: RequestResultOptions = {},
): Promise<RequestResult<readonly DecodedDocumentWriterProjectionBatchItem[]>> {
  const path = documentWriterProjectionsBatch.path;
  const validator = documentWriterProjectionsBatch.isResponseFor(documentIds);
  const context = new PrincipalHistoryRequestContext(
    runtime,
    "POST",
    path,
    options,
    undefined,
    true,
  );
  const held =
    options.headers !== undefined
      ? NO_CITATIONS
      : await heldManifestCitationsBatch(
          citations,
          documentIds.map((id) => ({ id, kind: "document" as const })),
          options.signal,
        );

  const send = (
    activeHeld: HeldProjectionCitations,
    activeContext: PrincipalHistoryRequestContext,
  ) => {
    const knownCitations = toKnownCitationsBody(activeHeld);
    return principalHistoryRequest(runtime, {
      body: JSON.stringify({
        documentIds,
        ...(knownCitations ? { knownCitations } : {}),
      }),
      context: activeContext,
      decode: (value) =>
        decodeDocumentWriterProjectionBatch(
          value,
          activeHeld.bundles,
          activeHeld.kekLevels,
          activeHeld.directories,
        ),
      method: "POST",
      operation: queryDocumentWriterProjectionsOperation,
      path,
      validator,
    });
  };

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
