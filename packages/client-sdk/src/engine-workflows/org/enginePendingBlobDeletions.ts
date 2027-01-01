import type { PendingBlobDeletionsQuery } from "@tearleads/validators/operation";
import {
  type PendingBlobDeletionsResponse,
  PendingBlobDeletionsResponseSchema,
} from "@tearleads/validators/response";
import { errorMessage as unknownErrorMessage } from "../../data/shared/errorMessage";
import type { EngineClient } from "../../engine";
import type { RootRequestOutcome } from "../../workflows/root";
import {
  EngineRemoteWorkflowError,
  runEngineRemoteOrgWorkflow,
} from "../engineRemoteWorkflow";
import {
  type EngineOrgSessionOptions,
  signInForRequest,
} from "./engineOrgRequestSession";

type PendingBlobDeletionsOperation =
  "listAccessiblePendingBlobDeletions" | "listPendingBlobDeletions";

async function runEnginePendingBlobDeletionsQuery(
  client: EngineClient,
  operation: PendingBlobDeletionsOperation,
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
    const signIn = signInForRequest(client, options);
    if (signIn) {
      await signIn;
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

const listPendingBlobDeletions =
  (operation: PendingBlobDeletionsOperation) =>
  (
    client: EngineClient,
    organizationId: string,
    query?: PendingBlobDeletionsQuery,
    options?: EngineOrgSessionOptions,
  ) =>
    runEnginePendingBlobDeletionsQuery(
      client,
      operation,
      organizationId,
      query,
      options,
    );

export const listEnginePendingBlobDeletions = listPendingBlobDeletions(
  "listPendingBlobDeletions",
);

export const listEngineAccessiblePendingBlobDeletions =
  listPendingBlobDeletions("listAccessiblePendingBlobDeletions");
