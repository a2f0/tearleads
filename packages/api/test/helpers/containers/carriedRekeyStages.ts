import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { carriedRekeyStages } from "@tearleads/api-shared/schema";
import type { VerifiedContainerKekState } from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type {
  AccessManifestBundleWire,
  ContainerMutationRequest,
} from "@tearleads/validators/request";
import {
  type CarriedRekeyStageStatusResponse,
  isCarriedRekeyStageStatusResponse,
  isContainerRotationResponse,
} from "@tearleads/validators/response";
import { eq, inArray } from "drizzle-orm";
import { routeApp } from "../../../src/routeApp";
import { buildRekeyRequest } from "./containerMutationRotations";
import { postJson } from "./containerMutationRoutes";
import {
  buildBareRekeyMutation,
  deriveRotatedContainerState,
  fetchContainerProjection,
} from "./pureApiContainerOps";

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

export function postContainerAction(
  token: string,
  containerId: string,
  action: "move" | "rekey" | "revoke" | "share",
  body: unknown,
): Promise<Response> {
  return postJson({
    path: `/containers/${containerId}/${action}`,
    request: body,
    token,
  });
}

export async function rekeyContainerWithStage(
  token: string,
  containerId: string,
  request: ContainerMutationRequest,
  stageId: string,
): Promise<Response> {
  return postContainerAction(token, containerId, "rekey", {
    ...request,
    carriedRekeyStageId: stageId,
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

export async function uploadCarriedRekeyStageChunk(
  token: string,
  stageId: string,
  entries: ReadonlyArray<{
    readonly containerId: string;
    readonly request: ContainerMutationRequest;
  }>,
): Promise<CarriedRekeyStageStatusResponse> {
  return expectCarriedRekeyStageStatus(
    await uploadCarriedRekeyStageChunkRequest(token, stageId, entries),
    200,
  );
}

export async function findCarriedRekeyStageIds(
  stageIds: string | readonly string[],
): Promise<Array<{ readonly id: string }>> {
  const condition =
    typeof stageIds === "string"
      ? eq(carriedRekeyStages.id, stageIds)
      : inArray(carriedRekeyStages.id, [...stageIds]);
  return db
    .select({ id: carriedRekeyStages.id })
    .from(carriedRekeyStages)
    .where(condition);
}

export async function findOrgCarriedRekeyStageIds(
  organizationId: string,
): Promise<Array<{ readonly id: string }>> {
  return db
    .select({ id: carriedRekeyStages.id })
    .from(carriedRekeyStages)
    .where(eq(carriedRekeyStages.organizationId, organizationId));
}

interface SignChildRekeyInput {
  readonly childId: string;
  readonly parentBundle: AccessManifestBundleWire;
  readonly parentKekState: VerifiedContainerKekState;
  readonly parentPathPrefix?: readonly AccessManifestBundleWire[];
  readonly signer: TestUser;
}

async function signChildRekeyWithProjection(input: SignChildRekeyInput) {
  const projection = await fetchContainerProjection(
    input.signer,
    input.childId,
  );
  const path = [
    ...(input.parentPathPrefix ?? []),
    input.parentBundle,
    projection.bundle,
  ];
  const request = await buildRekeyRequest({
    parentKekState: input.parentKekState,
    previous: projection.bundle,
    previousContainerPath: path,
    previousKekState: projection.kekState,
    signer: input.signer,
  });
  return { path, projection, request };
}

export async function signChildRekeyRequest(
  input: SignChildRekeyInput,
): Promise<ContainerMutationRequest> {
  return (await signChildRekeyWithProjection(input)).request;
}

export async function signChildRekeyAndDerive(input: SignChildRekeyInput) {
  const { path, projection, request } =
    await signChildRekeyWithProjection(input);
  const rotated = await deriveRotatedContainerState({
    parentBundle: input.parentBundle,
    parentKekState: input.parentKekState,
    paths: [path],
    previous: projection.bundle,
    request,
  });
  return { request, rotated };
}

interface RootChildRotationStageInput {
  readonly childId: string;
  readonly organizationId: string;
  readonly owner: TestUser;
  readonly rootId: string;
}

export async function openRootChildRotationStage(
  input: RootChildRotationStageInput,
) {
  const rootRekey = await buildBareRekeyMutation(input.owner, input.rootId);
  const childReq = await signChildRekeyRequest({
    childId: input.childId,
    parentBundle: rootRekey.bundle,
    parentKekState: rootRekey.kekState,
    signer: input.owner,
  });
  const stage = await createContainerRotationStage(input.owner.token, {
    expectedContainerIds: [input.childId],
    organizationId: input.organizationId,
    targetContainerId: input.rootId,
  });
  return { childReq, rootRekey, stage };
}

export async function stageRootChildRotation(
  input: RootChildRotationStageInput,
) {
  const opened = await openRootChildRotationStage(input);
  const uploaded = await uploadCarriedRekeyStageChunk(
    input.owner.token,
    opened.stage.stageId,
    [{ containerId: input.childId, request: opened.childReq }],
  );
  return { ...opened, uploaded };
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

export async function promoteContainerRotationWithStage(input: {
  readonly action: "move" | "rekey" | "revoke";
  readonly containerId: string;
  readonly expectedCarriedIds: readonly string[];
  readonly request: ContainerMutationRequest;
  readonly stageId: string;
  readonly token: string;
}): Promise<void> {
  const promoted = await postContainerAction(
    input.token,
    input.containerId,
    input.action,
    {
      ...input.request,
      carriedRekeyStageId: input.stageId,
    },
  );
  expect(promoted.status, (await promoted.clone().text()).slice(0, 300)).toBe(
    200,
  );
  const body: unknown = await promoted.json();
  expect(isContainerRotationResponse(body)).toBe(true);
  if (isContainerRotationResponse(body)) {
    expect(body.containerRekeys?.map((item) => item.containerId)).toEqual([
      ...input.expectedCarriedIds,
    ]);
  }
  expect(await findCarriedRekeyStageIds(input.stageId)).toEqual([]);
}
