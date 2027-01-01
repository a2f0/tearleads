import { test } from "bun:test";
import { expectKeyingVectorFile } from "../core/keyingVectors.testFixtures";
import { verifyPrincipalPolicySnapshot } from "./principalPolicy";
import {
  signatureCases,
  signerKeyCases,
} from "./principalPolicySignatureCases.testUtils";
import { structuralCases } from "./principalPolicyStructuralCases.testUtils";
import {
  casesOf,
  policyVectorHeader,
  recordedAnswer,
  type VectorSignerKey,
} from "./principalPolicyVectorCases.testFixtures";
import { signerPublicKeyOf } from "./principalPolicyVectors.testFixtures";

const SNAPSHOT = "verifyPrincipalPolicySnapshot";

interface SnapshotArgs {
  readonly snapshot: Parameters<
    typeof verifyPrincipalPolicySnapshot
  >[0]["snapshot"];
  readonly signerPublicKeys: readonly VectorSignerKey[];
  readonly externalAuthority?: never;
  readonly expectedReference?: never;
}

const verifyWith = (signaturesVerify: boolean, args: SnapshotArgs) =>
  recordedAnswer(signaturesVerify, () =>
    verifyPrincipalPolicySnapshot({
      ...args,
      signerPublicKeys: args.signerPublicKeys.map(signerPublicKeyOf),
    }),
  );

const HEADER = policyVectorHeader(SNAPSHOT);

const operations = {
  [SNAPSHOT]: (args: SnapshotArgs) => verifyWith(true, args),
  [`${SNAPSHOT}.signatureRefused`]: (args: SnapshotArgs) =>
    verifyWith(false, args),
};

test("policy chains are refused as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "principal/policy_chain.jsonl",
    HEADER,
    casesOf(SNAPSHOT, [
      ...(await signerKeyCases()),
      ...(await structuralCases()),
    ]),
    operations,
  );
});

test("policy chain signatures answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "principal/policy_signatures.jsonl",
    HEADER,
    casesOf(SNAPSHOT, await signatureCases()),
    operations,
  );
});
