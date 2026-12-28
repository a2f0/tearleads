/**
 * Implementation-trace projections for `MemberIdentityCommitment.tla` and
 * `MemberIdentityChain.tla`.
 *
 * 1. `MemberIdentityCommitment`: drives the real `@tearleads/crypto` / Rust
 *    `@tearleads/core` identity-bundle commitment and principal-policy
 *    transition verifiers across `group` and `organization` projections for
 *    `original` and all six single-field mutations on `Receive` and `Continue`.
 * 2. `MemberIdentityChain`: drives the compiled Rust `tearleads-engine-wasm`
 *    `share` -> `refuse_unknown_person` -> `verify_roster_vouched_recipient`
 *    admission path across 19 of the model's 20 named scenarios, asserting
 *    terminal admission outcomes and newly committed
 *    `organization_observed_identity_pins` (`seen` and `depth`).
 *
 * Replays every recorded trace through TLC and requires tampered negative
 * controls to deadlock so neither projection oracle can silently go vacuous.
 */
import {
  CHAIN_MODEL_VOCABULARY,
  COMMITMENT_MODEL_VOCABULARY,
  formatTraceModuleName,
  LOCAL_TRUST_MODEL_DIRECTORY,
  MEMBER_IDENTITY_CHAIN_MODEL_PATH,
  MEMBER_IDENTITY_COMMITMENT_MODEL_PATH,
  parseRecordedChainTrace,
  parseRecordedCommitmentTrace,
  projectionFail,
  type RecordedChainTrace,
  type RecordedCommitmentTrace,
  renderChainTraceModule,
  renderCommitmentTraceModule,
} from "./memberIdentityTraceModules";
import {
  type RecordedProjectionTrace,
  requireTrace,
  runTraceProjection,
  type TraceProjection,
} from "./traceProjectionRunner";

const COMMITMENT_EXPECTED = ["commitment-group", "commitment-organization"];
const CHAIN_EXPECTED = [
  "chain-bad-anchor",
  "chain-bad-intermediate",
  "chain-bad-target",
  "chain-departed",
  "chain-departed-before-event",
  "chain-direct",
  "chain-external",
  "chain-forward",
  "chain-missing-page",
  "chain-missing-pin",
  "chain-observed-anchor",
  "chain-readded",
  "chain-removed",
  "chain-repeated",
  "chain-self",
  "chain-too-deep-deeper",
  "chain-transitive",
  "chain-unanchored",
  "chain-unauthorized",
];

function flipCommitmentStep(
  trace: RecordedCommitmentTrace,
  predicate: (step: RecordedCommitmentTrace["steps"][number]) => boolean,
  suffix: string,
): RecordedCommitmentTrace {
  const index = trace.steps.findIndex(predicate);
  if (index === -1) {
    projectionFail(
      `negative control ${suffix} could not find matching step in ${trace.scenario}.`,
    );
  }
  const steps = trace.steps.map((step, i) =>
    i === index
      ? {
          ...step,
          observed: {
            outcome:
              step.observed.outcome === "accepted"
                ? ("refused" as const)
                : ("accepted" as const),
          },
        }
      : step,
  );
  return { ...trace, scenario: `${trace.scenario}-${suffix}`, steps };
}

function commitmentNegativeControls(
  traces: readonly RecordedCommitmentTrace[],
): RecordedCommitmentTrace[] {
  const missing =
    "negative controls require both group and organization commitment traces.";
  const byKind = {
    group: requireTrace(traces, "commitment-group", missing),
    organization: requireTrace(traces, "commitment-organization", missing),
  } as const;
  const cases = [
    ["group", "Receive", "original", "refuse-original-receive"],
    ["group", "Receive", "domain", "accept-domain-receive"],
    ["organization", "Receive", "signingKey", "accept-signing-key-receive"],
    ["organization", "Continue", "original", "refuse-original-continue"],
    ["group", "Continue", "kemKey", "accept-kem-key-continue"],
  ] as const;
  return cases.map(([kind, action, bundle, suffix]) =>
    flipCommitmentStep(
      byKind[kind],
      (step) => step.action === action && step.bundle === bundle,
      suffix,
    ),
  );
}

function flipChainOutcome(trace: RecordedChainTrace): RecordedChainTrace {
  const flipped =
    trace.steps[0].observed.outcome === "accepted"
      ? ("refused" as const)
      : ("accepted" as const);
  return {
    ...trace,
    scenario: `${trace.scenario}-misprojected`,
    steps: [
      {
        action: "Admit",
        observed: {
          outcome: flipped,
          vouchedUsers: flipped === "accepted" ? ["b"] : [],
        },
      },
    ],
  };
}

function dropIntermediateHop(trace: RecordedChainTrace): RecordedChainTrace {
  const { outcome, vouchedUsers } = trace.steps[0].observed;
  if (outcome !== "accepted" || vouchedUsers.length < 2) {
    projectionFail(
      `negative control requires a multi-hop accepted trace, got ${trace.scenario}.`,
    );
  }
  return {
    ...trace,
    scenario: `${trace.scenario}-dropped-hop`,
    steps: [
      {
        action: "Admit",
        observed: {
          outcome: "accepted",
          vouchedUsers: vouchedUsers.slice(0, 1),
        },
      },
    ],
  };
}

function chainNegativeControls(
  traces: readonly RecordedChainTrace[],
): RecordedChainTrace[] {
  const missing =
    "negative controls require the recorded MemberIdentityChain traces.";
  const pick = (name: string) => requireTrace(traces, name, missing);
  return [
    flipChainOutcome(pick("chain-direct")),
    flipChainOutcome(pick("chain-transitive")),
    dropIntermediateHop(pick("chain-transitive")),
    flipChainOutcome(pick("chain-readded")),
    flipChainOutcome(pick("chain-forward")),
    flipChainOutcome(pick("chain-observed-anchor")),
    flipChainOutcome(pick("chain-unauthorized")),
  ];
}

function runLocalTrustProjection<Trace extends RecordedProjectionTrace>(
  modelName: string,
  modelPath: string,
  vocabulary: readonly string[],
  testFile: string,
  traceDirectoryEnv: string,
  expectedTraces: readonly string[],
  temporaryPrefix: string,
  parseRecordedTrace: TraceProjection<Trace>["parseRecordedTrace"],
  renderTraceModule: TraceProjection<Trace>["renderTraceModule"],
  negativeControls: TraceProjection<Trace>["negativeControls"],
): void {
  runTraceProjection({
    modelName,
    modelPath,
    modelDirectory: LOCAL_TRUST_MODEL_DIRECTORY,
    vocabulary,
    scenarios: {
      cwd: "packages/client-sdk",
      tests: [`src/data/keyingProjectionVerification/${testFile}`],
      traceDirectoryEnv,
    },
    expectedTraces,
    temporaryPrefix,
    parseRecordedTrace,
    renderTraceModule,
    traceModuleName: formatTraceModuleName,
    negativeControls,
  });
}

runLocalTrustProjection(
  "MemberIdentityCommitment",
  MEMBER_IDENTITY_COMMITMENT_MODEL_PATH,
  COMMITMENT_MODEL_VOCABULARY,
  "memberIdentityCommitmentProjection.test.ts",
  "MEMBER_IDENTITY_COMMITMENT_TRACE_DIR",
  COMMITMENT_EXPECTED,
  "tearleads-identity-commitment",
  parseRecordedCommitmentTrace,
  renderCommitmentTraceModule,
  commitmentNegativeControls,
);

runLocalTrustProjection(
  "MemberIdentityChain",
  MEMBER_IDENTITY_CHAIN_MODEL_PATH,
  CHAIN_MODEL_VOCABULARY,
  "memberIdentityChainProjection.test.ts",
  "MEMBER_IDENTITY_CHAIN_TRACE_DIR",
  CHAIN_EXPECTED,
  "tearleads-identity-chain",
  parseRecordedChainTrace,
  renderChainTraceModule,
  chainNegativeControls,
);
