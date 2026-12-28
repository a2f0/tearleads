import type { PendingBlobDeletionsQuery } from "@tearleads/validators/operation";
import {
  type PendingBlobDeletionsResponse,
  PendingBlobDeletionsResponseSchema,
} from "@tearleads/validators/response";
import { errorMessage as unknownErrorMessage } from "../../data/shared/errorMessage";
import type { EngineClient } from "../../engine";
import type { RootRequestOutcome } from "../../workflows/root";
import { ensureAuthenticatedEngineSyncSession } from "../auth/engineAuthSessionHelpers";
import {
  EngineRemoteWorkflowError,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import type { EngineOrgSessionOptions } from "./engineOrgQueries";

async function runEnginePendingBlobDeletionsQuery(
  client: EngineClient,
  operation: "listPendingBlobDeletions" | "listAccessiblePendingBlobDeletions",
  organizationId: string,
  query?: PendingBlobDeletionsQuery,
  options?: EngineOrgSessionOptions,
): Promise<RootRequestOutcome<PendingBlobDeletionsResponse>> {
  const sameSignIn = options?.tearleads?.session.captureSignIn();
  const suppressed = (): RootRequestOutcome<PendingBlobDeletionsResponse> => ({
    message: "Session changed while loading pending deletions.",
    ok: false,
    status: null,
  });
  try {
    if (options?.tearleads && options.apiBaseUrl) {
      await ensureAuthenticatedEngineSyncSession(
        client,
        options.apiBaseUrl,
        options.tearleads,
      );
      if (sameSignIn && !sameSignIn()) return suppressed();
    }
    const data = await runEngineRemoteOrgWorkflow(client, {
      ...(query?.cursor ? { cursor: query.cursor } : {}),
      ...(query?.limit !== undefined ? { limit: query.limit } : {}),
      operation,
      organizationId,
    });
    if (sameSignIn && !sameSignIn()) return suppressed();
    return {
      data: PendingBlobDeletionsResponseSchema.parse(data),
      ok: true,
    };
  } catch (error: unknown) {
    if (sameSignIn && !sameSignIn()) return suppressed();
    return {
      message: unknownErrorMessage(error),
      ok: false,
      status: error instanceof EngineRemoteWorkflowError ? error.status : null,
    };
  }
}

export function listEnginePendingBlobDeletions(
  client: EngineClient,
  organizationId: string,
  query?: PendingBlobDeletionsQuery,
  options?: EngineOrgSessionOptions,
): Promise<RootRequestOutcome<PendingBlobDeletionsResponse>> {
  return runEnginePendingBlobDeletionsQuery(
    client,
    "listPendingBlobDeletions",
    organizationId,
    query,
    options,
  );
}

export function listEngineAccessiblePendingBlobDeletions(
  client: EngineClient,
  organizationId: string,
  query?: PendingBlobDeletionsQuery,
  options?: EngineOrgSessionOptions,
): Promise<RootRequestOutcome<PendingBlobDeletionsResponse>> {
  return runEnginePendingBlobDeletionsQuery(
    client,
    "listAccessiblePendingBlobDeletions",
    organizationId,
    query,
    options,
  );
}
