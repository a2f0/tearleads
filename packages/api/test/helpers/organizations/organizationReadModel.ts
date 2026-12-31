import { expect } from "bun:test";
import type { TestUser } from "@tearleads/test-utils";
import { isOrganizationReadModelResponse } from "@tearleads/validators/response";
import invariant from "invariant";
import { routeApp } from "../../../src/routeApp";

async function loadOrganizationReadModel(
  actor: TestUser,
  organizationId: string,
  query: string,
) {
  const response = await routeApp.request(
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
) {
  const body = await loadOrganizationReadModel(actor, organizationId, "");
  invariant(body.mode === "snapshot", "expected a read-model snapshot");
  return body;
}

/** What changed in the organization since `cursor`. */
export async function loadOrganizationReadModelDelta(
  actor: TestUser,
  organizationId: string,
  cursor: string,
) {
  const query = new URLSearchParams({ cursor }).toString();
  const body = await loadOrganizationReadModel(
    actor,
    organizationId,
    `?${query}`,
  );
  invariant(body.mode === "delta", "expected a read-model delta");
  return body;
}
