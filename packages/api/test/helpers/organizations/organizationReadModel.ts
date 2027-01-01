import { expect } from "bun:test";
import type { TestUser } from "@tearleads/test-utils";
import { isOrganizationReadModelResponse } from "@tearleads/validators/response";
import invariant from "invariant";
import { routeApp } from "../../../src/routeApp";

async function loadOrganizationReadModel(
  actor: TestUser,
  organizationId: string,
  query: string,
  app: Pick<typeof routeApp, "request"> = routeApp,
) {
  const response = await app.request(
    `/organizations/${organizationId}/read-model${query}`,
    { headers: { Authorization: `Bearer ${actor.token}` } },
  );
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  invariant(
    isOrganizationReadModelResponse(body),
    "expected organization read model",
  );
  return body;
}

export async function loadOrganizationReadModelSnapshot(
  actor: TestUser,
  organizationId: string,
  app: Pick<typeof routeApp, "request"> = routeApp,
) {
  const body = await loadOrganizationReadModel(actor, organizationId, "", app);
  invariant(body.mode === "snapshot", "expected a read-model snapshot");
  return body;
}

/** What changed in the organization since `cursor`. */
export async function loadOrganizationReadModelDelta(
  actor: TestUser,
  organizationId: string,
  cursor: string,
  app: Pick<typeof routeApp, "request"> = routeApp,
) {
  const query = new URLSearchParams({ cursor }).toString();
  const body = await loadOrganizationReadModel(
    actor,
    organizationId,
    `?${query}`,
    app,
  );
  invariant(body.mode === "delta", "expected a read-model delta");
  return body;
}
