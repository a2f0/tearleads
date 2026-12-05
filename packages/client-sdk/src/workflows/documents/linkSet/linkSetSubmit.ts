import type { DocumentLinkSetMutationRequest } from "@tearleads/validators/request";
import type { DocumentLinkSetMutationResponse } from "@tearleads/validators/response";
import type {
  DocumentLinkSetMutationApi,
  DocumentLinkSetMutationOperation,
  MaterializedDocumentLinkSetMutationPlan,
} from "../../../data/documents/shared/types";
import type { LinkSetSubmitFailure } from "./linkSetLegMachine";

/** What a link-set leg needs to submit its request. */
export interface LinkSetSubmitInput {
  readonly apiClient: DocumentLinkSetMutationApi;
  readonly beforeSubmit?: (() => Promise<boolean>) | undefined;
  readonly documentId: string;
  readonly operation: DocumentLinkSetMutationOperation;
  readonly stillCurrent?: (() => boolean) | undefined;
}

/** How the API answered a link-set request; `ended` when it was not sent. */
type LinkSetSubmission =
  | { readonly kind: "ended" }
  | { readonly failure: LinkSetSubmitFailure; readonly kind: "refused" }
  | {
      readonly kind: "committed";
      readonly response: DocumentLinkSetMutationResponse;
    };

async function submitLinkSetMutation(
  input: LinkSetSubmitInput,
  expectedOrganizationId: string,
  request: DocumentLinkSetMutationRequest,
): Promise<LinkSetSubmission> {
  if (input.stillCurrent?.() === false) return { kind: "ended" };
  const { apiClient } = input;
  // Preserve the HTTP failure for the durable move-intent queue. Its host
  // report waits until the leg knows the refusal is not one it recovers from.
  const resultFn =
    input.operation === "link"
      ? apiClient.linkDocumentResult.bind(apiClient)
      : apiClient.unlinkDocumentResult.bind(apiClient);
  const result = await resultFn(input.documentId, request, {
    expectedPaymentRequiredOrganizationId: expectedOrganizationId,
    reportErrors: false,
  });
  if (result.ok) return { kind: "committed", response: result.data };
  const { code, message, report, status } = result;
  return {
    failure: { code, message, report, status },
    kind: "refused",
  };
}

/**
 * Submit the leg's request. Every refusal reaches `onSubmitFailure` unless
 * the operation is no longer current.
 */
export async function submitLinkSetLeg(
  input: LinkSetSubmitInput,
  materializedPlan: MaterializedDocumentLinkSetMutationPlan,
  onSubmitFailure: (failure: LinkSetSubmitFailure) => void,
): Promise<{
  readonly completedPlan: MaterializedDocumentLinkSetMutationPlan["plan"];
  readonly kind: "committed";
  readonly response: DocumentLinkSetMutationResponse;
} | null> {
  const completedPlan = materializedPlan.plan;
  if (input.beforeSubmit && !(await input.beforeSubmit())) {
    return null;
  }
  const submission = await submitLinkSetMutation(
    input,
    completedPlan.state.organizationId,
    completedPlan.request,
  );
  if (submission.kind === "committed") {
    return { ...submission, completedPlan };
  }
  if (submission.kind === "ended" || input.stillCurrent?.() === false) {
    return null;
  }
  onSubmitFailure(submission.failure);
  return null;
}
