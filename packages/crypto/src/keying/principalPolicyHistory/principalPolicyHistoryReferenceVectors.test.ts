import { test } from "bun:test";
import { expectKeyingVectorFile } from "../core/keyingVectors.testFixtures";
import { casesOf } from "../principalPolicy/principalPolicyVectorCases.testFixtures";
import { createPrincipalPolicyHistoryVerifier } from "./principalPolicyHistory";
import { historyReferenceCases } from "./principalPolicyHistoryReferenceCases.testUtils";
import { verifyPrincipalPolicyHistoryReferences } from "./principalPolicyHistoryReferences";
import {
  finishedHistory,
  type HistoryReferenceVectorArgs,
  recordedHistory,
} from "./principalPolicyHistoryVectors.testFixtures";

const REFERENCES = "verifyPrincipalPolicyHistoryReferences";

async function verifyReferences(args: HistoryReferenceVectorArgs) {
  const { history } = await finishedHistory(
    createPrincipalPolicyHistoryVerifier,
    args,
  );
  const result = await verifyPrincipalPolicyHistoryReferences({
    history,
    references: args.references,
    checkpointReference: args.checkpointReference,
  } as Parameters<typeof verifyPrincipalPolicyHistoryReferences>[0]);
  if (!result.ok) throw result.error;
  return recordedHistory(result.value);
}

test("history references answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "principal/history_references.jsonl",
    [
      "verifyPrincipalPolicyHistoryReferences against the history a verifier",
      "issues once it has accepted the vector's pages, with every signature of",
      "those pages said to verify: what the answered history retains.",
      "Recorded from packages/crypto/src/keying/principalPolicyHistory at",
      "4ca6607f9, before the core replaced it, under Bun 1.4.3.",
    ],
    casesOf(REFERENCES, await historyReferenceCases()),
    { [REFERENCES]: verifyReferences },
  );
});
