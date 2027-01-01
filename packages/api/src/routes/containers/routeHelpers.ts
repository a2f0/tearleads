import {
  type HttpOperation,
  operationRoutePath,
} from "@tearleads/validators/operation";
import type { KnownTransparencyCheckpoints } from "@tearleads/validators/request";
import type { Context, MiddlewareHandler } from "hono";
import { Hono } from "hono";
import type { SessionEnv } from "../../middleware/session";
import type { PublishedRealtimeEvent } from "../../realtime/publishedRealtimeEvents";
import { ContainerMutationError } from "../../services/containers/mutations";
import type { ApiServiceRuntime } from "../../services/runtime";
import { resolveContainerManifestTransparencyProof } from "../../services/transparency/objectProofAttachment";
import { headersValidator } from "../../validators/headers";
import { jsonRequestValidator } from "../../validators/jsonRequest";
import { pathParamsValidator } from "../../validators/pathParams";
import type { SafeParseSchema } from "../../validators/schema";
import { respondToStatusError } from "../errorResponse";
import {
  readKnownTransparencyCheckpoints,
  respondToTransparencyProofError,
} from "../transparency/checkpointHeader";

export interface ContainerCommandRouteDeps {
  readonly publish: (event: PublishedRealtimeEvent) => Promise<void>;
  readonly requireAuth: MiddlewareHandler<SessionEnv>;
  readonly runtime: ApiServiceRuntime;
}

/**
 * Boxes a generic schema output in a plain object so Hono's
 * `ExcludeResponseType<T>` reduces directly without type assertions.
 */
export function boxSafeParseSchema<T>(
  schema: SafeParseSchema<T>,
): SafeParseSchema<{ readonly value: T }> {
  return {
    safeParse(input) {
      const result = schema.safeParse(input);
      return result.success
        ? { data: { value: result.data }, success: true }
        : result;
    },
  };
}

export function tryRespondToContainerMutationError(
  c: Context<SessionEnv>,
  error: unknown,
): Response | null {
  const proofResponse = respondToTransparencyProofError(c, error);
  if (proofResponse) return proofResponse;
  if (error instanceof ContainerMutationError) {
    return c.json(error.body ?? { error: error.message }, error.status);
  }
  return null;
}

export function respondToContainerMutationError(
  c: Context<SessionEnv>,
  error: unknown,
): Response {
  const response = tryRespondToContainerMutationError(c, error);
  if (response) return response;
  throw error;
}

export function respondToContainerReadError(
  c: Context<SessionEnv>,
  error: unknown,
  errorClass: Parameters<typeof respondToStatusError>[2],
): Response {
  return (
    respondToTransparencyProofError(c, error) ??
    respondToStatusError(c, error, errorClass)
  );
}

type TransparencyProofTarget = Parameters<
  typeof resolveContainerManifestTransparencyProof
>[1];

type ResolvedTransparencyProof = Exclude<
  Awaited<ReturnType<typeof resolveContainerManifestTransparencyProof>>,
  undefined
>;

type TransparencyProofAwareResponse = {
  readonly transparencyProof?: ResolvedTransparencyProof | undefined;
};

export async function withContainerTransparencyProof<
  TResponse extends TransparencyProofAwareResponse,
>(
  runtime: ApiServiceRuntime,
  target: TransparencyProofTarget,
  knownCheckpoints: KnownTransparencyCheckpoints | undefined,
  response: TResponse,
): Promise<TResponse> {
  const transparencyProof = await resolveContainerManifestTransparencyProof(
    runtime,
    target,
    { knownCheckpoints, postCommit: true },
  );
  return transparencyProof === undefined
    ? response
    : { ...response, transparencyProof };
}

export function createContainerCommandRoute<
  TBody,
  TResponse extends TransparencyProofAwareResponse,
>(input: {
  readonly deps: ContainerCommandRouteDeps;
  readonly execute: (args: {
    readonly containerId: string;
    readonly request: TBody;
    readonly session: SessionEnv["Variables"]["session"];
  }) => Promise<{
    readonly proofTarget: TransparencyProofTarget;
    readonly response: TResponse;
  }>;
  readonly onError?: (c: Context<SessionEnv>, error: unknown) => Response;
  readonly operation: Pick<HttpOperation, "method" | "path"> & {
    readonly body: SafeParseSchema<TBody>;
    readonly headers: SafeParseSchema<
      Parameters<typeof readKnownTransparencyCheckpoints>[0]
    >;
    readonly params: SafeParseSchema<{ readonly containerId: string }>;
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
    pathParamsValidator(operation.params),
    async (c) => {
      try {
        const { proofTarget, response } = await input.execute({
          containerId: c.req.valid("param").containerId,
          request: c.req.valid("json").value,
          session: c.get("session"),
        });
        return c.json<TResponse>(
          await withContainerTransparencyProof(
            input.deps.runtime,
            proofTarget,
            readKnownTransparencyCheckpoints(c.req.valid("header")),
            response,
          ),
        );
      } catch (error) {
        return input.onError
          ? input.onError(c, error)
          : respondToContainerMutationError(c, error);
      }
    },
  );

  return route;
}
