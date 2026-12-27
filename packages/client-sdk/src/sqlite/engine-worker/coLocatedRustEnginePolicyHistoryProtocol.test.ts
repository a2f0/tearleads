import { describe, expect, test } from "bun:test";
import {
  extractMalformedRequestId,
  isCoLocatedRustEngineRequest,
} from "./coLocatedRustEngineProtocol";

describe("coLocatedRustEngineProtocol getLocalPolicyHistoryPage validation", () => {
  const validInput = {
    organizationId: "org-1",
    pinnedStateHash: "a".repeat(64),
    principalId: "org-1",
    principalType: "organization",
  };

  test("accepts valid organization and group local policy history requests", () => {
    const validSamples: unknown[] = [
      { id: 1111, input: validInput, method: "getLocalPolicyHistoryPage" },
      {
        id: 1112,
        input: { ...validInput, beforeVersion: 4 },
        method: "getLocalPolicyHistoryPage",
      },
      {
        id: 1113,
        input: {
          ...validInput,
          principalId: "grp-1",
          principalType: "group",
        },
        method: "getLocalPolicyHistoryPage",
      },
    ];
    for (const sample of validSamples) {
      expect(isCoLocatedRustEngineRequest(sample)).toBe(true);
    }
  });

  test("rejects malformed local policy history requests and preserves request ids", () => {
    const invalidSamples = [
      {
        id: 2111,
        input: { ...validInput, beforeVersion: 1 },
        method: "getLocalPolicyHistoryPage",
      },
      {
        id: 2112,
        input: { ...validInput, principalType: "bogus" },
        method: "getLocalPolicyHistoryPage",
      },
      {
        id: 2113,
        input: { ...validInput, pinnedStateHash: "" },
        method: "getLocalPolicyHistoryPage",
      },
      {
        id: 2114,
        input: { ...validInput, organizationId: "" },
        method: "getLocalPolicyHistoryPage",
      },
    ];
    for (const sample of invalidSamples) {
      expect(isCoLocatedRustEngineRequest(sample)).toBe(false);
      expect(extractMalformedRequestId(sample)).toBe(sample.id);
    }
  });
});
