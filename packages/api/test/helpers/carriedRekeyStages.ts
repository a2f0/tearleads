import { expect } from "bun:test";
import type { ContainerMutationRequest } from "@tearleads/validators/request";
import {
  type CarriedRekeyStageStatusResponse,
  isCarriedRekeyStageStatusResponse,
} from "@tearleads/validators/response";
import { routeApp } from "../../src/routeApp";

export function carriedRekeyStageHeaders(token: string) {
  return {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
}

export async function openCarriedRekeyStage(
  token: string,
  body: Record<string, unknown>,
): Promise<Response> {
  return routeApp.request("/containers/carried-rekey-stages", {
    body: JSON.stringify(body),
    headers: carriedRekeyStageHeaders(token),
    method: "POST",
  });
}

export async function getCarriedRekeyStageRequest(
  token: string,
  stageId: string,
): Promise<Response> {
  return routeApp.request(`/containers/carried-rekey-stages/${stageId}`, {
    headers: { Authorization: `Bearer ${token}` },
    method: "GET",
  });
}

export async function abandonCarriedRekeyStageRequest(
  token: string,
  stageId: string,
): Promise<Response> {
  return routeApp.request(`/containers/carried-rekey-stages/${stageId}`, {
    headers: { Authorization: `Bearer ${token}` },
    method: "DELETE",
  });
}

interface ContainerRotationStageInput {
  readonly expectedContainerIds: readonly string[];
  readonly organizationId: string;
  readonly targetContainerId: string;
}

export async function openContainerRotationStage(
  token: string,
  input: ContainerRotationStageInput,
): Promise<Response> {
  return openCarriedRekeyStage(token, {
    ...input,
    targetKind: "container_rotation",
  });
}

export async function createContainerRotationStage(
  token: string,
  input: ContainerRotationStageInput,
): Promise<CarriedRekeyStageStatusResponse> {
  return expectCarriedRekeyStageStatus(
    await openContainerRotationStage(token, input),
    201,
  );
}

export async function rekeyContainerWithStage(
  token: string,
  containerId: string,
  request: ContainerMutationRequest,
  stageId: string,
): Promise<Response> {
  return routeApp.request(`/containers/${containerId}/rekey`, {
    body: JSON.stringify({
      ...request,
      carriedRekeyStageId: stageId,
    }),
    headers: carriedRekeyStageHeaders(token),
    method: "POST",
  });
}

export async function uploadCarriedRekeyStageChunkRequest(
  token: string,
  stageId: string,
  entries: ReadonlyArray<{
    readonly containerId: string;
    readonly request: ContainerMutationRequest;
  }>,
): Promise<Response> {
  return routeApp.request(
    `/containers/carried-rekey-stages/${stageId}/chunks`,
    {
      body: JSON.stringify({ entries }),
      headers: carriedRekeyStageHeaders(token),
      method: "PUT",
    },
  );
}

export async function expectCarriedRekeyStageStatus(
  response: Response,
  expectedStatus: 200 | 201,
): Promise<CarriedRekeyStageStatusResponse> {
  expect(response.status, (await response.clone().text()).slice(0, 300)).toBe(
    expectedStatus,
  );
  const body: unknown = await response.json();
  if (!isCarriedRekeyStageStatusResponse(body)) {
    throw new Error("Expected carried-rekey stage status response");
  }
  return body;
}
