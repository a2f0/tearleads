import { expect, spyOn, test } from "bun:test";
import { expectKeyingVectorFile } from "../core/keyingVectors.testFixtures";
import { principalKeyingClient } from "../core/principalKeyingClient";
import { casesOf } from "../principalPolicy/principalPolicyVectorCases.testFixtures";
import {
  createPrincipalPolicyHistoryVerifier,
  createPrincipalPolicyHistoryVerifierWithin,
} from "./principalPolicyHistory";
import {
  chainPageCases,
  historyPageCases,
} from "./principalPolicyHistoryPageCases.testUtils";
import {
  appendHistoryPages,
  type HistoryVectorArgs,
  type MakeHistoryVerifier,
} from "./principalPolicyHistoryVectors.testFixtures";

const APPEND = "appendPrincipalPolicyHistory";

const HEADER = [
  "A principal policy history verifier's append, of each page in order, with",
  "every signature said to verify and (signatureRefused) with every one said",
  "not to: what each append returned, the verifier's external authority",
  "reference and latest accepted projection, and the signers a verifier with",
  "no checkpoint reports for the same pages. A signer's key is spelled as its",
  "length and the byte it is filled with.",
  "Recorded from packages/crypto/src/keying/principalPolicyHistory at",
  "4ca6607f9, before the core replaced its page verification, under Bun 1.4.3.",
];

const operationsOf = (make: MakeHistoryVerifier) => ({
  [APPEND]: (args: HistoryVectorArgs) => appendHistoryPages(make, true, args),
  [`${APPEND}.signatureRefused`]: (args: HistoryVectorArgs) =>
    appendHistoryPages(make, false, args),
});

const operations = operationsOf(createPrincipalPolicyHistoryVerifier);

test("policy chains appended as history pages answer as their vectors say", async () => {
  await expectKeyingVectorFile(
    "principal/history_chain_pages.jsonl",
    HEADER,
    casesOf(APPEND, await chainPageCases()),
    operations,
  );
});

test("history pages answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "principal/history_pages.jsonl",
    HEADER,
    casesOf(APPEND, await historyPageCases()),
    operations,
  );
});

/*
 * A page longer than a keying request crosses into the core in runs of its
 * entries. A verifier given less room than a request has crosses the
 * vectors' short pages that way, and must answer for each as for the page
 * whole. A signer key takes 2,592 code units of that room. With one or two
 * keys beside it, a run holds the entry before it and one or two signed
 * states; a page left less room than that is verified as one too long to
 * cross is, and answers the same.
 */
test.each([30_000, 22_000])(
  "pages that cross in runs of %d code units answer as the same vectors say",
  async (room) => {
    const crossed = spyOn(
      principalKeyingClient,
      "verifyPrincipalPolicyHistoryPage",
    );
    try {
      const within = operationsOf((input) =>
        createPrincipalPolicyHistoryVerifierWithin(input, room),
      );
      await expectKeyingVectorFile(
        "principal/history_chain_pages.jsonl",
        HEADER,
        casesOf(APPEND, await chainPageCases()),
        within,
      );
      await expectKeyingVectorFile(
        "principal/history_pages.jsonl",
        HEADER,
        casesOf(APPEND, await historyPageCases()),
        within,
      );
      // Pages did cross in several runs: each run another follows says so.
      const followed = crossed.mock.calls.filter(([request]) => request?.more);
      expect(followed.length).toBeGreaterThan(60);
    } finally {
      crossed.mockRestore();
    }
  },
);
