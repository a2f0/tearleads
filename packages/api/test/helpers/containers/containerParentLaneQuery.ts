import { expect } from "bun:test";
import type { ListContainerParentLanesRequest } from "@tearleads/validators/request";
import {
  isListContainerParentLanesResponse,
  type ListContainersResponse,
} from "@tearleads/validators/response";
import { routeApp } from "../../../src/routeApp";

type ParentLaneRequest = Omit<
  ListContainerParentLanesRequest["lanes"][number],
  "watermark"
> & {
  readonly watermark?:
    | ListContainerParentLanesRequest["lanes"][number]["watermark"]
    | undefined;
};

export function requestContainerParentLanes(
  token: string,
  lanes: ReadonlyArray<ParentLaneRequest>,
): Promise<Response> {
  return Promise.resolve(
    routeApp.request("/containers/parent-lanes/query", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        lanes: lanes.map((lane) => ({
          ...lane,
          watermark: lane.watermark ?? null,
        })),
      }),
    }),
  );
}

export function requestSingleContainerParentLane(input: {
  readonly limit?: number;
  readonly parentId?: string | null | undefined;
  readonly token: string;
  readonly watermark?:
    | { readonly id: string; readonly updatedAt: string }
    | null
    | undefined;
}): Promise<Response> {
  const parentId = input.parentId ?? null;
  return requestContainerParentLanes(input.token, [
    {
      laneId: parentId ?? "root",
      ...(input.limit === undefined ? {} : { limit: input.limit }),
      parentId,
      watermark: input.watermark ?? null,
    },
  ]);
}

export async function readContainerParentLaneResults(response: Response) {
  const body: unknown = await response.json();
  if (!isListContainerParentLanesResponse(body)) {
    throw new Error("Expected a container parent-lane response");
  }
  return body.results;
}

export async function readContainerParentLanePage(
  response: Response,
  laneId?: string,
): Promise<ListContainersResponse> {
  const results = await readContainerParentLaneResults(response);
  const result =
    laneId === undefined
      ? results.length === 1
        ? results[0]
        : undefined
      : results.find((candidate) => candidate.laneId === laneId);
  if (!result || !("page" in result)) {
    throw new Error(
      laneId === undefined
        ? "Expected one container parent lane page"
        : `Expected container parent lane page ${laneId}`,
    );
  }
  return result.page;
}

/** One lane's page for the caller, expecting the listing to succeed. */
export async function readSingleContainerParentLane(
  input: Parameters<typeof requestSingleContainerParentLane>[0],
): Promise<ListContainersResponse> {
  const response = await requestSingleContainerParentLane(input);
  expect(response.status).toBe(200);
  return readContainerParentLanePage(response);
}

export function firstContainerTombstone(page: ListContainersResponse) {
  const tombstone = page.tombstones[0];
  if (!tombstone) {
    throw new Error("Expected a container tombstone");
  }
  return tombstone;
}
