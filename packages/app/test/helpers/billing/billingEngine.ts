import { expect, spyOn } from "bun:test";
import {
  createEngineClient,
  type EngineClient,
  type EngineClientCommand,
  type EngineTransportPushHandlers,
} from "@tearleads/client-sdk";
import * as IdentityEngine from "../../../src/providers/engine/useIdentityEngineClient";
import { makeBaseSyncStatus } from "../engineIntegrationHarness";

type BillingRequest = Extract<
  EngineClientCommand,
  { readonly method: "remoteBillingWorkflow" }
>["input"];

/**
 * What the engine answers to each billing request. One that the test leaves out
 * answers with nothing. One that throws fails, with the error's `code` and
 * `status`.
 */
export type BillingAnswers = Partial<
  Record<BillingRequest["action"], (request: BillingRequest) => unknown>
>;

/** An engine that does nothing but answer billing requests. */
export function createBillingEngine(answers: BillingAnswers): EngineClient {
  let push: EngineTransportPushHandlers | null = null;
  let requests = 0;
  const workflow = {
    kind: "remoteOrgWorkflow",
    operation: "billing",
  } as const;
  const settle = async (request: BillingRequest, requestId: number) => {
    const lastWorkflowResult = await Promise.resolve(request)
      .then((asked) => answers[asked.action]?.(asked))
      .then(
        (answer) => ({
          ...workflow,
          data: { ...(typeof answer === "object" ? answer : {}) },
          ok: true as const,
          requestId,
        }),
        (error: Error & { code?: string; status?: number }) => ({
          ...workflow,
          error: error.message,
          errorCode: error.code ?? null,
          ok: false as const,
          requestId,
          status: error.status ?? null,
        }),
      );
    push?.onSyncStatus?.(makeBaseSyncStatus({ lastWorkflowResult }));
  };
  return createEngineClient({
    async close() {},
    async execute(command) {
      if (command.method !== "remoteBillingWorkflow") return { kind: "closed" };
      const pendingHttpRequestId = ++requests;
      void settle(command.input, pendingHttpRequestId);
      return {
        kind: "syncStatus",
        status: makeBaseSyncStatus({ pendingHttpRequestId }),
      };
    },
    subscribePushEvents(handlers) {
      push = handlers;
      return () => {
        push = null;
      };
    },
  });
}

/** Every component uses an engine that answers so, until the spy is restored. */
export function stubBillingEngine(answers: BillingAnswers) {
  return spyOn(IdentityEngine, "useIdentityEngineClient").mockReturnValue(
    createBillingEngine(answers),
  );
}

/** Matches a billing request for the organization, with these details. */
export function billingRequest(
  organizationId: string,
  details: Partial<BillingRequest> = {},
) {
  return expect.objectContaining({ ...details, organizationId });
}
