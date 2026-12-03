import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import { CONTAINER_NOT_FOUND_ERROR_CODE } from "@tearleads/validators/response";
import { authenticate } from "../../../test/helpers/authenticate";
import { listContainerDocumentLane } from "../../../test/helpers/containerDocumentLaneQuery";
import { registerUser } from "../../../test/helpers/registerUser";
import {
  decodeServedContainerProjectionItem,
  queryContainerWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";
import { routeApp } from "../../routeApp";

test("behavior-bearing container 404s carry the exact absence code", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const containerId = crypto.randomUUID();

  const deleteResponse = await routeApp.request(`/containers/${containerId}`, {
    method: "DELETE",
    headers: { Authorization: `Bearer ${owner.token}` },
  });
  expect(deleteResponse.status).toBe(404);
  expect(await deleteResponse.json()).toEqual({
    code: CONTAINER_NOT_FOUND_ERROR_CODE,
    error: "Container not found",
  });

  const projectionResponse = await queryContainerWriterProjectionRequest(
    containerId,
    owner.token,
  );
  expect(projectionResponse.status).toBe(200);
  expect(
    decodeServedContainerProjectionItem(await projectionResponse.json()),
  ).toEqual({
    containerId,
    failure: {
      code: CONTAINER_NOT_FOUND_ERROR_CODE,
      error: "Container not found",
      status: 404,
    },
  });
});

test("a batched document lane carries the exact absence code", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);

  expect(
    await listContainerDocumentLane(owner.token, {
      containerId: crypto.randomUUID(),
    }),
  ).toEqual({
    failure: {
      code: CONTAINER_NOT_FOUND_ERROR_CODE,
      error: "Container not found",
      status: 404,
    },
    laneId: "lane-0",
  });
});
