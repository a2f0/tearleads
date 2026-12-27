import { expect, test } from "bun:test";
import { HealthResponseSchema } from "../response";
import { operationRequestPath, operationRoutePath } from "./definition";
import { getHealthOperation } from "./health";
import {
  expectOpenApiOperationContract,
  expectPublicContract,
  requireOpenApiOperation,
} from "./operationContract.testUtils";

test("health operation owns its HTTP contract", () => {
  expectPublicContract(
    getHealthOperation,
    "health.get",
    "GET",
    [413, 500, 503],
    {
      path: "/",
      responses: { 200: HealthResponseSchema },
    },
  );
  expect(operationRoutePath(getHealthOperation)).toBe("/");
  expect(operationRequestPath(getHealthOperation, {})).toBe("/");
});

test("health OpenAPI documents its shared contract", () => {
  expectOpenApiOperationContract(requireOpenApiOperation("/", "get"), {
    operationId: "health.get",
    parameters: [],
    responses: ["200", "413", "500", "503"],
    security: [],
  });
});
