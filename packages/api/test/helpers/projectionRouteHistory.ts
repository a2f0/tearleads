import { getProjectionPolicyHistoryOperation } from "@tearleads/validators/operation";
import { routeApp } from "../../src/routeApp";

export async function followPreparedProjectionResponse(
  send: () => Response | Promise<Response>,
  delayMs = 0,
): Promise<Response> {
  const progress = new Set<string>();
  for (let attempt = 0; attempt < 2048; attempt += 1) {
    const response = await send();
    if (response.status !== 202) return response;
    const pending = getProjectionPolicyHistoryOperation.responses[202].parse(
      await response.json(),
    );
    if (progress.has(pending.progressToken)) {
      throw new Error("Projection preparation stalled");
    }
    progress.add(pending.progressToken);
    if (delayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw new Error("Projection preparation exceeded the fixture budget");
}

function projectionRouteRequest(
  path: string,
  token: string,
  init?: RequestInit,
): Promise<Response> {
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${token}`);
  return followPreparedProjectionResponse(() =>
    routeApp.request(path, {
      ...init,
      headers,
    }),
  );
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
