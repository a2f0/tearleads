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
  recorded,
  type VectorSignerKey,
} from "./principalPolicyVectorCases.testFixtures";
import {
  publicKeyOf,
  withPolicySignaturesSaidTo,
} from "./principalPolicyVectors.testFixtures";

const SNAPSHOT = "verifyPrincipalPolicySnapshot";

interface SnapshotArgs {
  readonly snapshot: Parameters<
    typeof verifyPrincipalPolicySnapshot
  >[0]["snapshot"];
  readonly signerPublicKeys: readonly VectorSignerKey[];
  readonly externalAuthority?: never;
  readonly expectedReference?: never;
}

async function verifyWith(signaturesVerify: boolean, args: SnapshotArgs) {
  const { value: result, asked } = await withPolicySignaturesSaidTo(
    signaturesVerify,
    () =>
      verifyPrincipalPolicySnapshot({
        snapshot: args.snapshot,
        externalAuthority: args.externalAuthority,
        expectedReference: args.expectedReference,
        signerPublicKeys: args.signerPublicKeys.map((key) => ({
          userId: key.userId as string,
          signingKeyFingerprint: key.signingKeyFingerprint as string,
          signingPublicKey: publicKeyOf(key),
        })),
      } as never),
  );
  if (!result.ok) {
    throw result.error;
  }
  return recorded(result.value, asked);
}

const HEADER = [
  "verifyPrincipalPolicySnapshot, with every signature said to verify and",
  "(signatureRefused) with every one said not to. A signer's key is spelled",
  "as its length and the byte it is filled with.",
  "Recorded from packages/crypto/src/keying/principalPolicy at df0f5b51e,",
  "before the core replaced it, under Bun 1.4.3.",
];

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
