import { describe, expect, test } from "bun:test";
import {
  isPaymentRequiredErrorResponse,
  QueryDocumentPullsResponseSchema,
} from "@tearleads/validators/response";
import { isRustCrossTabMessage } from "../coLocatedRustCrossTabMessages";
import { isCoLocatedRustEnginePushEvent } from "../protocol/coLocatedRustEngineProtocol";
import { organizationsRefusedForPayment } from "./coLocatedRustPaymentRequired";

const PULLS_URL = "https://api.example.test/documents/pulls/query";
const encode = (text: string) => new TextEncoder().encode(text);

const refusalOf = (organizationId: string) => ({
  error: "Organization sync is not active",
  organizationId,
  reason: "billing_inactive",
});

function refusedItem(documentId: string, organizationId: string) {
  return {
    documentId,
    failure: { body: refusalOf(organizationId), status: 402 },
  };
}

function askedForPulls(text: string, request: { method?: string } = {}) {
  return organizationsRefusedForPayment({
    body: encode(text),
    method: request.method ?? "POST",
    status: 200,
    url: PULLS_URL,
  });
}

function refusedWith(text: string) {
  return organizationsRefusedForPayment({
    body: encode(text),
    method: "POST",
    status: 402,
    url: "https://api.example.test/documents/doc-1/sync",
  });
}

describe("organizationsRefusedForPayment", () => {
  test("names the organization of a refused request", () => {
    const refusal = refusalOf("org-1");
    expect(isPaymentRequiredErrorResponse(refusal)).toBe(true);
    expect(refusedWith(JSON.stringify(refusal))).toEqual(["org-1"]);
  });

  test.each([
    ["a page of a proxy", "<html>Payment required</html>"],
    ["an empty body", ""],
    ["no organization", JSON.stringify({ error: "pay" })],
    ["an empty organization", JSON.stringify(refusalOf(""))],
    ["another type", JSON.stringify({ organizationId: 7 })],
    ["a list", "[]"],
  ])("blocks nothing for a 402 with %s", (_case, text) => {
    expect(refusedWith(text)).toEqual([]);
  });

  test("names each organization of a batched pull once", () => {
    const response = {
      results: [
        refusedItem("doc-1", "org-1"),
        { deferred: true, documentId: "doc-2" },
        refusedItem("doc-3", "org-2"),
        refusedItem("doc-4", "org-1"),
        {
          documentId: "doc-5",
          failure: { body: { error: "No access" }, status: 403 },
        },
      ],
    };
    expect(QueryDocumentPullsResponseSchema.safeParse(response).success).toBe(
      true,
    );
    expect(askedForPulls(JSON.stringify(response))).toEqual(["org-1", "org-2"]);
  });

  test("reads a refusal only from the answer to a batched pull", () => {
    const refused = JSON.stringify({ results: [refusedItem("d", "org-1")] });
    expect(askedForPulls(refused)).toEqual(["org-1"]);
    const spaced = JSON.stringify(JSON.parse(refused), null, 2);
    expect(askedForPulls(spaced)).toEqual(["org-1"]);
    expect(askedForPulls(refused, { method: "GET" })).toEqual([]);
    expect(
      organizationsRefusedForPayment({
        body: encode(refused),
        method: "POST",
        status: 200,
        url: "https://api.example.test/documents/doc-1/sync",
      }),
    ).toEqual([]);
    expect(askedForPulls(`{"status":402`)).toEqual([]);
  });
});

test("only a named organization crosses from the worker and between tabs", () => {
  const pushed = { event: "paymentRequired", organizationId: "org-1" };
  expect(isCoLocatedRustEnginePushEvent(pushed)).toBe(true);
  for (const organizationId of [null, ""]) {
    expect(isCoLocatedRustEnginePushEvent({ ...pushed, organizationId })).toBe(
      false,
    );
  }

  const relayed = {
    epoch: 1,
    leaderId: "tab-1",
    organizationId: "org-1",
    type: "payment-required",
  };
  expect(isRustCrossTabMessage(relayed)).toBe(true);
  for (const organizationId of [7, ""]) {
    expect(isRustCrossTabMessage({ ...relayed, organizationId })).toBe(false);
  }
  expect(isRustCrossTabMessage({ ...relayed, epoch: undefined })).toBe(false);
});
