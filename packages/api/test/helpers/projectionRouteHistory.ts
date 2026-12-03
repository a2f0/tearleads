import type { ApiClient } from "@tearleads/api-client";
import { getProjectionPolicyHistoryOperation } from "@tearleads/validators/operation";
import { PrincipalPolicySnapshotPageResponseSchema } from "@tearleads/validators/response";
import { routeApp } from "../../src/routeApp";

async function projectionRouteRequest(
  path: string,
  token: string,
  init?: RequestInit,
): Promise<Response> {
  const progress = new Set<string>();
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${token}`);
  for (let attempt = 0; attempt < 2048; attempt++) {
    const response = await routeApp.request(path, {
      ...init,
      headers,
    });
    if (response.status !== 202) return response;
    const pending = getProjectionPolicyHistoryOperation.responses[202].parse(
      await response.json(),
    );
    if (progress.has(pending.progressToken))
      throw new Error("Projection preparation stalled");
    progress.add(pending.progressToken);
  }
  throw new Error("Projection preparation exceeded the fixture budget");
}

export function projectionContainerQueryRequest(
  containerId: string,
  token: string,
): Promise<Response> {
  return projectionRouteRequest("/containers/writer-projections/query", token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ containerIds: [containerId] }),
  });
}

export function projectionDocumentQueryRequest(
  documentId: string,
  token: string,
): Promise<Response> {
  return projectionRouteRequest("/documents/writer-projections/query", token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentIds: [documentId] }),
  });
}

export function projectionRouteHistory(
  token: string,
): Pick<ApiClient, "getProjectionPolicyHistoryPages"> {
  return {
    async *getProjectionPolicyHistoryPages(source, options = {}) {
      let afterVersion = options.afterVersion ?? 0;
      do {
        const known = options.knownCurrentState;
        const query = new URLSearchParams({
          grant: source.grant,
          afterVersion: String(afterVersion),
          ...(known ? { knownStateHash: known.stateHash } : {}),
        });
        const response = await projectionRouteRequest(
          `/principals/history?${query}`,
          token,
        );
        if (!response.ok)
          throw new Error(
            `Projection history failed: ${response.status}: ${await response.text()}`,
          );
        const page = PrincipalPolicySnapshotPageResponseSchema.parse(
          await response.json(),
        );
        const currentState = known ?? page.currentState;
        if (!currentState || (known && page.currentState !== null))
          throw new Error("Projection history answered the wrong head form");
        const data = { ...page, currentState };
        yield { ok: true as const, data };
        if (data.historyPage.nextAfterVersion === null) return;
        afterVersion = data.historyPage.nextAfterVersion;
      } while (afterVersion < source.head.version);
    },
  };
}
