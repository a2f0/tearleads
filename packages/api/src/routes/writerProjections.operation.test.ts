import { test } from "bun:test";
import {
  queryContainerWriterProjectionsOperation,
  queryDocumentWriterProjectionsOperation,
} from "@tearleads/validators/operation";
import type { MiddlewareHandler } from "hono";
import {
  expectRoutesRegisterOperations,
  expectRoutesRejectUnauthenticated,
} from "../../test/helpers/routes/operationRouteFixtures";
import type { SessionEnv } from "../middleware/session";
import type { ApiServiceRuntime } from "../services/runtime";
import { createContainerWriterProjectionRoute } from "./containers/writerProjection";
import { createDocumentWriterProjectionRoute } from "./documents/writerProjection";

const runtime = {} as ApiServiceRuntime;

test("writer projection routes register from shared operations", () => {
  const requireAuth: MiddlewareHandler<SessionEnv> = (_c, next) => next();
  expectRoutesRegisterOperations([
    {
      operation: queryContainerWriterProjectionsOperation,
      route: createContainerWriterProjectionRoute({ requireAuth, runtime }),
    },
    {
      operation: queryDocumentWriterProjectionsOperation,
      route: createDocumentWriterProjectionRoute({ requireAuth, runtime }),
    },
  ]);
});

test("writer projection routes authenticate before boundary parsing", async () => {
  const requireAuth: MiddlewareHandler<SessionEnv> = async (c) =>
    c.json({ error: "Unauthorized" }, 401);
  const init = {
    body: "{}",
    headers: { "Content-Type": "application/json" },
    method: "POST",
  };
  await expectRoutesRejectUnauthenticated([
    {
      init,
      path: "/containers/writer-projections/query",
      route: createContainerWriterProjectionRoute({ requireAuth, runtime }),
    },
    {
      init,
      path: "/documents/writer-projections/query",
      route: createDocumentWriterProjectionRoute({ requireAuth, runtime }),
    },
  ]);
});
