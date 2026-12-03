import {
  DOCUMENT_MUTATION_ERROR_CODES,
  DOCUMENT_SYNC_ERROR_CODES,
} from "@tearleads/validators/response";
import type { ProxiedApiRequest } from "../proxiedApiResponse";

function pathOf(request: ProxiedApiRequest): string {
  return new URL(request.url).pathname;
}

function readJsonProperty(body: string | null, key: string): unknown {
  try {
    const parsed: unknown = JSON.parse(body ?? "");
    return typeof parsed === "object" && parsed !== null
      ? Reflect.get(parsed, key)
      : undefined;
  } catch {
    return undefined;
  }
}

function isSuccess(request: ProxiedApiRequest): boolean {
  return request.status >= 200 && request.status < 300;
}

function isRetryableDocumentSyncFailure(request: ProxiedApiRequest): boolean {
  const code = readJsonProperty(request.responseBody, "code");
  return (
    request.method === "POST" &&
    request.status === 409 &&
    /^\/documents\/[^/]+\/sync$/u.test(pathOf(request)) &&
    (code === DOCUMENT_SYNC_ERROR_CODES.stateStale ||
      code === DOCUMENT_SYNC_ERROR_CODES.updateIdConflict ||
      code === DOCUMENT_SYNC_ERROR_CODES.checkpointCoverageConflict)
  );
}

function hasLaterSuccessfulRetry(
  requests: readonly ProxiedApiRequest[],
  failedRequestIndex: number,
): boolean {
  const failedRequest = requests[failedRequestIndex];
  return requests
    .slice(failedRequestIndex + 1)
    .some(
      (request) =>
        request.method === failedRequest?.method &&
        request.url === failedRequest.url &&
        request.status >= 200 &&
        request.status < 400,
    );
}

/**
 * The document id a `POST /documents` 409 `document_manifest_already_exists`
 * was issued for, or null for any other request. A device recovering an
 * identity re-creates the self contact under its deterministic id, which the
 * identity's first device already created; `createRemoteDocument` treats that
 * conflict as an idempotent create and adopts the existing document
 * (`isDocumentManifestAlreadyExistsConflict`).
 */
function stableDocumentCreateConflictId(
  request: ProxiedApiRequest,
): string | null {
  if (
    request.method !== "POST" ||
    request.status !== 409 ||
    pathOf(request) !== "/documents" ||
    readJsonProperty(request.responseBody, "code") !==
      DOCUMENT_MUTATION_ERROR_CODES.manifestAlreadyExists
  ) {
    return null;
  }
  const event = readJsonProperty(request.requestBody, "event");
  const documentId =
    typeof event === "object" && event !== null
      ? Reflect.get(event, "objectId")
      : undefined;
  return typeof documentId === "string" && documentId.length > 0
    ? documentId
    : null;
}

function parseWriterProjectionQueryResults(
  request: ProxiedApiRequest,
): readonly Record<string, unknown>[] | null {
  const path = pathOf(request);
  if (
    request.method !== "POST" ||
    (path !== "/containers/writer-projections/query" &&
      path !== "/documents/writer-projections/query")
  ) {
    return null;
  }
  if (!request.responseBody) return null;
  try {
    const parsed: unknown = JSON.parse(request.responseBody);
    if (typeof parsed !== "object" || parsed === null) return null;
    const results = Reflect.get(parsed, "results");
    if (!Array.isArray(results)) return null;
    return results.filter(
      (item): item is Record<string, unknown> =>
        typeof item === "object" && item !== null,
    );
  } catch {
    return null;
  }
}

function hasWriterProjectionBatchFailure(request: ProxiedApiRequest): boolean {
  const results = parseWriterProjectionQueryResults(request);
  if (!results) return false;
  return results.some(
    (item) =>
      typeof Reflect.get(item, "failure") === "object" &&
      Reflect.get(item, "failure") !== null,
  );
}

/**
 * The conflict is resolved only when the same session later succeeds at a
 * request for that document (its sync or writer projection, which adoption
 * performs) and the conflict did not repeat for that document.
 */
function isAdoptedDocumentCreateConflict(
  requests: readonly ProxiedApiRequest[],
  index: number,
): boolean {
  const conflict = requests[index];
  const documentId = conflict ? stableDocumentCreateConflictId(conflict) : null;
  if (!conflict || !documentId) return false;
  const repeats = requests.filter(
    (request) => stableDocumentCreateConflictId(request) === documentId,
  ).length;
  const isAdoptionRequest = (request: ProxiedApiRequest): boolean => {
    const path = pathOf(request);
    if (path === `/documents/${documentId}/sync`) return true;
    if (path !== "/documents/writer-projections/query" || !request.requestBody)
      return false;
    try {
      const parsed: unknown = JSON.parse(request.requestBody);
      const ids =
        typeof parsed === "object" && parsed !== null
          ? Reflect.get(parsed, "documentIds")
          : null;
      if (!Array.isArray(ids) || !ids.includes(documentId)) return false;
      const results = parseWriterProjectionQueryResults(request);
      if (!results) return false;
      return results.some(
        (item) =>
          Reflect.get(item, "documentId") === documentId &&
          "projection" in item &&
          !("failure" in item),
      );
    } catch {
      return false;
    }
  };
  return (
    repeats === 1 &&
    requests
      .slice(index + 1)
      .some(
        (request) =>
          request.authorization === conflict.authorization &&
          isSuccess(request) &&
          isAdoptionRequest(request),
      )
  );
}

/** Failures that may still resolve while the runtime settles. */
export function mayResolvePostShareFailure(
  request: ProxiedApiRequest,
): boolean {
  return (
    isRetryableDocumentSyncFailure(request) ||
    stableDocumentCreateConflictId(request) !== null
  );
}

export function listUnresolvedPostShareFailures(
  requests: readonly ProxiedApiRequest[],
): ProxiedApiRequest[] {
  const unresolved = requests.filter((request, index) => {
    if (request.status < 400) {
      return hasWriterProjectionBatchFailure(request);
    }
    if (
      isRetryableDocumentSyncFailure(request) &&
      hasLaterSuccessfulRetry(requests, index)
    ) {
      return false;
    }
    return !isAdoptedDocumentCreateConflict(requests, index);
  });
  // An adopted create conflict counts as resolved only when nothing else
  // failed; any other unresolved failure keeps every conflict in the report.
  if (unresolved.length === 0) return unresolved;
  return requests.filter(
    (request, index) =>
      unresolved.includes(request) ||
      (stableDocumentCreateConflictId(request) !== null &&
        isAdoptedDocumentCreateConflict(requests, index)),
  );
}
