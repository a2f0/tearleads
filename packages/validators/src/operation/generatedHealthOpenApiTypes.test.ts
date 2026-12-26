import { test } from "bun:test";
import type { HealthResponse } from "../response";
import type { operations, paths } from "./generatedOpenApi";
import {
  assertType,
  type IsEqual,
  type NormalizeWireType,
} from "./openApiTypeAssertions.testUtils";

type HealthOperation = operations["health.get"];
type HealthOperationResponse =
  HealthOperation["responses"][200]["content"]["application/json"];

test("generated OpenAPI types match the health contract", () => {
  assertType<IsEqual<paths["/"]["get"], HealthOperation>>();
  assertType<
    IsEqual<
      NormalizeWireType<HealthOperationResponse>,
      NormalizeWireType<HealthResponse>
    >
  >();
});
