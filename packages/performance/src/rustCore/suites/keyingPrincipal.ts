import {
  createPrincipalPolicyHistoryVerifier,
  generateKemKeyPair,
  type ReferencedPrincipalHead,
  verifyPrincipalPolicyBundle,
  verifySignedPrincipalState,
} from "@tearleads/crypto";
import {
  createBundle,
  createPolicySigner,
  policyMember,
  signPolicyState,
} from "@tearleads/crypto/principal-policy-test-fixtures";
import {
  type BenchmarkSuite,
  crossCheck,
  type OperationSpec,
  patternBytes,
} from "../suite";
import { clearVerifiedSignatureCaches } from "./signatureCaches";

const PRINCIPAL_ID = "benchmark-group";

/** Three signed states: genesis, a member added, and a routine successor. */
async function policyChain() {
  const signer = await createPolicySigner("benchmark-admin");
  const member = await createPolicySigner("benchmark-member");
  const shared = {
    principalId: PRINCIPAL_ID,
    principalKeyPair: generateKemKeyPair(patternBytes(64, 53, 27)),
    signer,
  };
  const grown = {
    members: [{ userId: signer.userId }, { userId: member.userId }],
    projection: [policyMember(signer, "admin"), policyMember(member)],
  };
  const first = await signPolicyState({
    ...shared,
    version: 1,
    prevStateHash: null,
    members: [{ userId: signer.userId }],
  });
  const second = await signPolicyState({
    ...shared,
    ...grown,
    version: 2,
    prevStateHash: first.state.stateHash,
  });
  const third = await signPolicyState({
    ...shared,
    ...grown,
    version: 3,
    prevStateHash: second.state.stateHash,
  });
  return { signer, first, second, third };
}

async function prepare(): Promise<readonly OperationSpec[]> {
  const { signer, first, second, third } = await policyChain();
  const head: ReferencedPrincipalHead = {
    principalType: "group",
    principalId: PRINCIPAL_ID,
    version: third.state.version,
    keyEpoch: third.state.keyEpoch,
    stateHash: third.state.stateHash,
    keyFingerprint: third.state.keyFingerprint,
  };
  const bundle = {
    bundle: createBundle({
      current: third,
      previous: [first.entry, second.entry],
    }),
    expectedReference: head,
    signerPublicKeys: [signer],
  };
  const page = {
    entries: [first.entry, second.entry, third.entry],
    signerPublicKeys: [signer],
  };
  const verifyHistory = async (): Promise<boolean> => {
    const verifier = createPrincipalPolicyHistoryVerifier({
      principalId: PRINCIPAL_ID,
      principalType: "group",
    });
    return (await verifier.append(page)).ok && verifier.finish(head).ok;
  };

  const verifiedBundle = await verifyPrincipalPolicyBundle(bundle);
  if (!verifiedBundle.ok) throw verifiedBundle.error;
  crossCheck(
    (await verifyHistory()) &&
      (await verifySignedPrincipalState(third.state, signer.signingPublicKey)),
    "an honest principal policy history or state does not verify",
  );
  crossCheck(
    !(
      await verifyPrincipalPolicyBundle({
        ...bundle,
        expectedReference: { ...head, stateHash: "0".repeat(64) },
      })
    ).ok &&
      !(await verifySignedPrincipalState(
        { ...third.state, signature: second.state.signature },
        signer.signingPublicKey,
      )),
    "a principal policy verifier accepts an artifact it should refuse",
  );

  return [
    {
      id: "keying-principal.verify-policy-bundle",
      group: "Principal policy",
      label: "Verify a policy bundle (3 signed states, first sight)",
      iterationsPerSample: 30,
      activeBackend: "js",
      runActive: async () => {
        clearVerifiedSignatureCaches();
        if (!(await verifyPrincipalPolicyBundle(bundle)).ok) {
          throw new Error("principal policy bundle refused");
        }
      },
    },
    {
      id: "keying-principal.verify-policy-history",
      group: "Principal policy history",
      label: "Verify a policy history page (3 signed states, first sight)",
      iterationsPerSample: 30,
      activeBackend: "js",
      runActive: async () => {
        clearVerifiedSignatureCaches();
        if (!(await verifyHistory())) {
          throw new Error("principal policy history refused");
        }
      },
    },
    {
      id: "keying-principal.verify-signed-state",
      group: "Principal state",
      label: "Verify one signed principal state (first sight)",
      iterationsPerSample: 120,
      activeBackend: "js",
      runActive: async () => {
        clearVerifiedSignatureCaches();
        if (
          !(await verifySignedPrincipalState(
            third.state,
            signer.signingPublicKey,
          ))
        ) {
          throw new Error("signed principal state refused");
        }
      },
    },
  ];
}

/** Slice 3C: principal policy, its history, and signed principal states. */
export const keyingPrincipalSuite: BenchmarkSuite = {
  id: "keying-principal",
  label: "Principal keying verification",
  prepare,
};
