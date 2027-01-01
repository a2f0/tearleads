import { expect, test } from "bun:test";
import { computePrincipalMemberEnvelopesRoot } from "../../principalState/principalMemberEnvelopes";
import { verifyPrincipalPolicyBundle } from "../index";
import {
  createBundle,
  createPolicySigner,
  expectVerificationError,
  signPolicyState,
} from "./principalPolicyTestFixtures";

/** The first state of a group whose one member is `signer`. */
const signGroup = (
  signer: Awaited<ReturnType<typeof createPolicySigner>>,
  memberEnvelopes?: Parameters<typeof signPolicyState>[0]["memberEnvelopes"],
) =>
  signPolicyState({
    principalId: "group-member-envelopes",
    version: 1,
    prevStateHash: null,
    members: [{ userId: signer.userId }],
    ...(memberEnvelopes ? { memberEnvelopes } : {}),
    signer,
  });

test("verifyPrincipalPolicyBundle rejects member envelopes that do not match the signed root", async () => {
  const signer = await createPolicySigner();
  const current = await signGroup(signer);
  const bundle = createBundle({ current });

  const result = await verifyPrincipalPolicyBundle({
    bundle: {
      ...bundle,
      currentMemberEnvelopes: {
        ...bundle.currentMemberEnvelopes,
        envelopes: [],
      },
    },
    signerPublicKeys: [signer],
  });

  expectVerificationError(result, "hash_mismatch");
});

test("verifyPrincipalPolicyBundle rejects signed envelopes outside the projection", async () => {
  const signer = await createPolicySigner();
  const base = await signGroup(signer);
  const signerEnvelope = base.memberEnvelopes[0];
  if (!signerEnvelope) {
    throw new Error("Expected signer envelope");
  }
  const extraEnvelope = {
    ...signerEnvelope,
    userId: "user-outside-projection",
    memberKeyFingerprint: "2".repeat(64),
  };
  const current = await signGroup(signer, [signerEnvelope, extraEnvelope]);

  expect(
    await computePrincipalMemberEnvelopesRoot(current.memberEnvelopes),
  ).toBe(current.state.memberEnvelopesRoot);

  const result = await verifyPrincipalPolicyBundle({
    bundle: createBundle({ current }),
    signerPublicKeys: [signer],
  });

  if (result.ok) {
    throw new Error("Expected verification to fail");
  }
  expect(result.error.code).toBe("hash_mismatch");
  expect(result.error.message).toBe(
    "principal policy member envelopes do not match current projection",
  );
});
