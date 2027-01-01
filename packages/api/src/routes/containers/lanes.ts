import {
  type HttpOperation,
  listContainerDocumentLanesOperation,
  listContainerParentLanesOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type {
  ListContainerDocumentLanesResponse,
  ListContainerParentLanesResponse,
} from "@tearleads/validators/response";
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

function createContainerLanesRoute<TBody, TResponse>(input: {
  readonly deps: ContainerLanesRouteDeps;
  readonly errorClass: Parameters<typeof respondToStatusError>[2];
  readonly execute: (
    runtime: ApiServiceRuntime,
    userId: string,
    body: TBody,
  ) => Promise<TResponse>;
  readonly operation: Pick<HttpOperation, "method" | "path"> & {
    readonly body: SafeParseSchema<TBody>;
  };
}) {
  const route = new Hono<SessionEnv>();

  route.on(
    input.operation.method,
    operationRoutePath(input.operation),
    input.deps.requireAuth,
    jsonRequestValidator(boxSafeParseSchema(input.operation.body)),
    async (c) => {
      try {
        return c.json<TResponse>(
          await input.execute(
            input.deps.runtime,
            c.get("session").userId,
            c.req.valid("json").value,
          ),
        );
      } catch (error) {
        return respondToStatusError(c, error, input.errorClass);
      }
    },
  );

  return route;
}

export function createListContainerDocumentLanesRoute(
  deps: ContainerLanesRouteDeps,
) {
  return createContainerLanesRoute<
    Parameters<typeof listContainerDocumentLanes>[2],
    ListContainerDocumentLanesResponse
  >({
    deps,
    errorClass: ListContainerDocumentsError,
    execute: listContainerDocumentLanes,
    operation: listContainerDocumentLanesOperation,
  });
}

export function createListContainerParentLanesRoute(
  deps: ContainerLanesRouteDeps,
) {
  return createContainerLanesRoute<
    Parameters<typeof listContainerParentLanes>[2],
    ListContainerParentLanesResponse
  >({
    deps,
    errorClass: ListContainersError,
    execute: listContainerParentLanes,
    operation: listContainerParentLanesOperation,
  });
}
