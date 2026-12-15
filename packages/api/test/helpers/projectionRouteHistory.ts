import { getProjectionPolicyHistoryOperation } from "@tearleads/validators/operation";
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
