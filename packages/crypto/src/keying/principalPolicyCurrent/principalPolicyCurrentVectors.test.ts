import { test } from "bun:test";
import { expectKeyingVectorFile } from "../core/keyingVectors.testFixtures";
import { casesOf } from "../principalPolicy/principalPolicyVectorCases.testFixtures";
import { policyCurrentCases } from "./principalPolicyCurrentCases.testUtils";
import {
  type SuccessorVectorArgs,
  verifyBundleAgainstHistory,
  verifyCurrent,
  verifyMutation,
  verifySuccessor,
} from "./principalPolicyCurrentVectors.testFixtures";

const CURRENT = "verifyPrincipalPolicyCurrent";
const SUCCESSOR = "verifyPrincipalPolicyCurrentSuccessor";
const MUTATION = "verifyPrincipalPolicyCurrentMutation";
const BUNDLE = "verifyPrincipalPolicyBundleAgainstHistory";

test("current policies answer as their recorded vectors say", async () => {
  const cases = await policyCurrentCases();
  await expectKeyingVectorFile(
    "principal/policy_current.jsonl",
    [
      "verifyPrincipalPolicyCurrent, its successor and mutation verifiers, and",
      "verifyPrincipalPolicyBundleAgainstHistory, each against the history a",
      "verifier issues once it has accepted the vector's pages with every",
      "signature of them said to verify. A successor is recorded with its own",
      "signatures said to verify and (signatureRefused) said not to.",
      "Recorded from packages/crypto/src/keying at d9db84d1e, before the core",
      "replaced these verifiers, under Bun 1.4.3.",
    ],
    [
      ...casesOf(CURRENT, cases.current),
      ...casesOf(SUCCESSOR, cases.successor),
      ...casesOf(MUTATION, cases.mutation),
      ...casesOf(BUNDLE, cases.bundle),
    ],
    {
      [CURRENT]: verifyCurrent,
      [SUCCESSOR]: (args: SuccessorVectorArgs) => verifySuccessor(true, args),
      [`${SUCCESSOR}.signatureRefused`]: (args: SuccessorVectorArgs) =>
        verifySuccessor(false, args),
      [MUTATION]: verifyMutation,
      [BUNDLE]: verifyBundleAgainstHistory,
    },
  );
});
