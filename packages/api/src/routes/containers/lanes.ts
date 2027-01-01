import {
  type HttpOperation,
  listContainerDocumentLanesOperation,
  listContainerParentLanesOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import { listContainerDocumentLanes } from "../../services/containers/listContainerDocumentLanes";
import { ListContainerDocumentsError } from "../../services/containers/listContainerDocuments";
import { listContainerParentLanes } from "../../services/containers/listContainerParentLanes";
import { ListContainersError } from "../../services/containers/listContainers";
import type { ApiServiceRuntime } from "../../services/runtime";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import type { SafeParseSchema } from "../../validators/schema";
import { respondToStatusError } from "../errorResponse";
import { boxSafeParseSchema } from "./routeHelpers";

interface ContainerLanesRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

function createContainerLanesRoute<TBody, TResponse>(
  deps: ContainerLanesRouteDeps,
  operation: Pick<HttpOperation, "method" | "path"> & {
    readonly body: SafeParseSchema<TBody>;
    readonly responses: { readonly 200: SafeParseSchema<TResponse> };
  },
  execute: (
    runtime: ApiServiceRuntime,
    userId: string,
    body: TBody,
  ) => Promise<TResponse>,
  errorClass: Parameters<typeof respondToStatusError>[2],
) {
  const route = new Hono<SessionEnv>();

  route.on(
    operation.method,
    operationRoutePath(operation),
    deps.requireAuth,
    jsonRequestValidator(boxSafeParseSchema(operation.body)),
    async (c) => {
      try {
        return c.json<TResponse>(
          await execute(
            deps.runtime,
            c.get("session").userId,
            c.req.valid("json").value,
          ),
        );
      } catch (error) {
        return respondToStatusError(c, error, errorClass);
      }
    },
  );

  return route;
}

export function createListContainerDocumentLanesRoute(
  deps: ContainerLanesRouteDeps,
) {
  return createContainerLanesRoute(
    deps,
    listContainerDocumentLanesOperation,
    listContainerDocumentLanes,
    ListContainerDocumentsError,
  );
}

export function createListContainerParentLanesRoute(
  deps: ContainerLanesRouteDeps,
) {
  return createContainerLanesRoute(
    deps,
    listContainerParentLanesOperation,
    listContainerParentLanes,
    ListContainersError,
  );
}
