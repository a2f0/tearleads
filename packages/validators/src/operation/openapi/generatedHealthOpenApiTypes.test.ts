import { test } from "bun:test";
import type { HealthResponse } from "../../response";
import {
  assertTypes,
  type PathOperationMatches,
  type ResponseWireEqual,
} from "./openApiTypeAssertions.testUtils";

test("generated OpenAPI types match the health contract", () => {
  assertTypes<
    [
      PathOperationMatches<"/", "get", "health.get">,
      ResponseWireEqual<"health.get", HealthResponse>,
    ]
  >();
});
