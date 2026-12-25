import type { LocalOrganizationSummary } from "../../client";
import type { EngineClient } from "../../engine";

/** The organizations that this device knows, without a request to the server. */
export async function listEngineLocalOrganizations(
  client: EngineClient,
): Promise<LocalOrganizationSummary[]> {
  const response = await client.dispatch({ method: "listLocalOrganizations" });
  return response.kind === "localOrganizations"
    ? [...response.organizations]
    : [];
}
