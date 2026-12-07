import {
  createPqcClient,
  createPrincipalKeyingServiceClient,
} from "@tearleads/core";
import {
  createPrincipalPolicyHistoryVerifier,
  generateKemKeyPair,
  type PrincipalPolicyBundle,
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
  type SuiteContext,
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

/**
 * Verifies `state` through `@tearleads/core` directly: the core reads the
 * state and names its signature, and the signature is then checked. Throws
 * if the state does not verify, which is checked once here.
 */
function coreVerifier(
  context: SuiteContext,
  state: object,
  publicKey: Uint8Array,
): () => void {
  const principal = createPrincipalKeyingServiceClient(context.transport);
  const pqc = createPqcClient(context.transport);
  // The signed state as it crosses: no value of it needs a note.
  const artifact = { json: JSON.stringify(state), notes: [] };
  const verify = (): void => {
    const { obligations, outcome } = principal.verifySignedPrincipalState({
      state: artifact,
      publicKey,
    });
    const [obligation] = obligations;
    crossCheck(
      outcome.case === "value" &&
        obligations.length === 1 &&
        obligation !== undefined &&
        pqc.mlDsa87Verify({
          signature: obligation.signature,
          message: obligation.message,
          publicKey: obligation.publicKey,
        }).valid,
      "@tearleads/core refuses a signed principal state @tearleads/crypto accepts",
    );
  };
  verify();
  return verify;
}

/**
 * Verifies a policy bundle through `@tearleads/core` directly: the core
 * reads the chain, its expected head, and its current artifacts in one
 * crossing and names the signature of each state, and the signatures are
 * then checked together. Throws if the bundle does not verify, which is
 * checked once here.
 */
function coreBundleVerifier(
  context: SuiteContext,
  bundle: PrincipalPolicyBundle,
  expectedReference: ReferencedPrincipalHead,
  signer: {
    readonly userId: string;
    readonly signingKeyFingerprint: string;
    readonly signingPublicKey: Uint8Array;
  },
): () => void {
  const principal = createPrincipalKeyingServiceClient(context.transport);
  const pqc = createPqcClient(context.transport);
  // The bundle as it crosses: no value of it needs a note.
  const policy = {
    json: JSON.stringify({
      previousStates: bundle.previousStates,
      currentState: bundle.currentState,
      currentProjection: bundle.currentProjection,
      currentGrants: bundle.currentGrants,
      signers: [
        {
          userId: signer.userId,
          signingKeyFingerprint: signer.signingKeyFingerprint,
        },
      ],
      expectedReference,
      localCheckpoint: null,
      currentMemberEnvelopes: bundle.currentMemberEnvelopes,
    }),
    notes: [],
  };
  const request = {
    policy,
    signerPublicKeys: [signer.signingPublicKey],
    currentArtifacts: true,
    payloadCiphertext: new TextEncoder().encode(
      bundle.currentPayload.ciphertext,
    ),
  };
  const states = bundle.previousStates.length + 1;
  const verify = (): void => {
    const { obligations, outcome } =
      principal.verifyPrincipalPolicyChain(request);
    crossCheck(
      outcome.case === "value" &&
        obligations.length === states &&
        pqc.mlDsa87VerifyBatch({
          items: obligations.map(({ signature, message, publicKey }) => ({
            signature,
            message,
            publicKey,
          })),
        }).allValid,
      "@tearleads/core refuses a principal policy bundle @tearleads/crypto accepts",
    );
  };
  verify();
  return verify;
}

/**
 * Verifies a history page through `@tearleads/core` directly, as a verifier
 * with nothing accepted hands it one: the core walks the page's entries,
 * names the signature of each state, and appends them to an empty history
 * index, in one crossing, and the signatures are then checked together.
 * Throws if the page does not verify, which is checked once here.
 */
function coreHistoryVerifier(
  context: SuiteContext,
  entries: readonly object[],
  signer: {
    readonly userId: string;
    readonly signingKeyFingerprint: string;
    readonly signingPublicKey: Uint8Array;
  },
): () => void {
  const principal = createPrincipalKeyingServiceClient(context.transport);
  const pqc = createPqcClient(context.transport);
  // The page as it crosses: no value of it needs a note.
  const request = {
    page: {
      json: JSON.stringify({
        principalType: "group",
        principalId: PRINCIPAL_ID,
        previous: null,
        latestAuthority: null,
        entries,
        signers: [
          {
            userId: signer.userId,
            signingKeyFingerprint: signer.signingKeyFingerprint,
          },
        ],
        references: [],
        checkpoint: null,
        indexFrontier: [],
      }),
      notes: [],
    },
    signerPublicKeys: [signer.signingPublicKey],
    more: false,
  };
  const verify = (): void => {
    const { obligations, outcome } =
      principal.verifyPrincipalPolicyHistoryPage(request);
    crossCheck(
      outcome.case === "value" &&
        outcome.value.index?.root !== undefined &&
        obligations.length === entries.length &&
        pqc.mlDsa87VerifyBatch({
          items: obligations.map(({ signature, message, publicKey }) => ({
            signature,
            message,
            publicKey,
          })),
        }).allValid,
      "@tearleads/core refuses a principal history page @tearleads/crypto accepts",
    );
  };
  verify();
  return verify;
}

/** The head a signed state is, as a policy bundle is expected to end at. */
function headOf(state: {
  readonly version: number;
  readonly keyEpoch: number;
  readonly stateHash: string;
  readonly keyFingerprint: string;
}): ReferencedPrincipalHead {
  return {
    principalType: "group",
    principalId: PRINCIPAL_ID,
    version: state.version,
    keyEpoch: state.keyEpoch,
    stateHash: state.stateHash,
    keyFingerprint: state.keyFingerprint,
  };
}

async function prepare(
  context: SuiteContext,
): Promise<readonly OperationSpec[]> {
  const { signer, first, second, third } = await policyChain();
  const inCore = coreVerifier(context, third.state, signer.signingPublicKey);
  const head = headOf(third.state);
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

  const bundleInCore = coreBundleVerifier(context, bundle.bundle, head, signer);
  const historyInCore = coreHistoryVerifier(context, page.entries, signer);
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
      activeBackend: "rust-wasm",
      runActive: async () => {
        clearVerifiedSignatureCaches();
        if (!(await verifyPrincipalPolicyBundle(bundle)).ok) {
          throw new Error("principal policy bundle refused");
        }
      },
      runRust: bundleInCore,
    },
    {
      id: "keying-principal.verify-policy-history",
      group: "Principal policy history",
      label: "Verify a policy history page (3 signed states, first sight)",
      iterationsPerSample: 30,
      activeBackend: "rust-wasm",
      runActive: async () => {
        clearVerifiedSignatureCaches();
        if (!(await verifyHistory())) {
          throw new Error("principal policy history refused");
        }
      },
      runRust: historyInCore,
    },
    {
      id: "keying-principal.verify-signed-state",
      group: "Principal state",
      label: "Verify one signed principal state (first sight)",
      iterationsPerSample: 120,
      activeBackend: "rust-wasm",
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
      runRust: inCore,
    },
  ];
}

/** Slice 3C: principal policy, its history, and signed principal states. */
export const keyingPrincipalSuite: BenchmarkSuite = {
  id: "keying-principal",
  label: "Principal keying verification",
  prepare,
};
