import {
  type HttpOperation,
  operationRoutePath,
  queryContainerWriterProjectionsOperation,
} from "@tearleads/validators/operation";
import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import { queryContainerWriterProjections } from "../../services/containers/writerProjection";
import {
  PrincipalHistoryContinuation,
  PrincipalPolicyError,
} from "../../services/principals/shared";
import type { ApiServiceRuntime } from "../../services/runtime";
import { headersValidator } from "../../validators/headers";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import type { SafeParseSchema } from "../../validators/schema";
import {
  readKnownTransparencyCheckpoints,
  respondToTransparencyProofError,
} from "../transparency/checkpointHeader";
import { boxSafeParseSchema } from "./routeHelpers";

export interface WriterProjectionRouteDeps {
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

function respondToWriterProjectionError(
  c: Context<SessionEnv>,
  error: unknown,
): Response {
  const proofResponse = respondToTransparencyProofError(c, error);
  if (proofResponse) return proofResponse;
  if (error instanceof PrincipalHistoryContinuation) {
    return c.json(
      {
        code: error.code,
        committed: false,
        progressToken: error.progressToken,
      },
      202,
    );
  }
  if (error instanceof PrincipalPolicyError && error.status === 503) {
    return c.json({ error: error.message }, 503);
  }
  throw error;
}

export function createWriterProjectionRoute<
  TBody extends object,
  TResponse,
>(input: {
  readonly deps: WriterProjectionRouteDeps;
  readonly execute: (
    runtime: ApiServiceRuntime,
    request: TBody & {
      readonly knownCheckpoints: KnownTransparencyCheckpoints | undefined;
      readonly userId: string;
    },
  ) => Promise<TResponse>;
  readonly operation: Pick<HttpOperation, "method" | "path"> & {
    readonly body: SafeParseSchema<TBody>;
    readonly headers: SafeParseSchema<
      Parameters<typeof readKnownTransparencyCheckpoints>[0]
    >;
  };
}) {
  const route = new Hono<SessionEnv>();
  const { operation } = input;

  route.on(
    operation.method,
    operationRoutePath(operation),
    input.deps.requireAuth,
    headersValidator(operation.headers),
    jsonRequestValidator(boxSafeParseSchema(operation.body)),
    async (c) => {
      const session = c.get("session");
      c.header("Cache-Control", "no-store");
      try {
        return c.json<TResponse>(
          await input.execute(input.deps.runtime, {
            ...c.req.valid("json").value,
            knownCheckpoints: readKnownTransparencyCheckpoints(
              c.req.valid("header"),
            ),
            userId: session.userId,
          }),
        );
      } catch (error) {
        return respondToWriterProjectionError(c, error);
      }
    },
  );

  return route;
}

export function createContainerWriterProjectionRoute(
  deps: WriterProjectionRouteDeps,
) {
  return createWriterProjectionRoute({
    deps,
    execute: queryContainerWriterProjections,
    operation: queryContainerWriterProjectionsOperation,
  });
}
