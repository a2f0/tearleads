import { expect, test } from "bun:test";
import { createTestUser } from "@tearleads/test-utils";
import { CONTAINER_NOT_FOUND_ERROR_CODE } from "@tearleads/validators/response";
import { authenticate } from "../../../test/helpers/authenticate";
import { listContainerDocumentLane } from "../../../test/helpers/containers/containerDocumentLaneQuery";
import { registerUser } from "../../../test/helpers/registerUser";
import {
  decodeServedContainerProjectionItem,
  queryContainerWriterProjectionRequest,
} from "../../../test/helpers/servedWriterProjection";

test("behavior-bearing container 404s carry the exact absence code", async () => {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const containerId = crypto.randomUUID();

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
