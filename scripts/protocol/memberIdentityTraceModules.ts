/**
 * Pure trace-to-TLC projections for `MemberIdentityCommitment.tla` and
 * `MemberIdentityChain.tla`: fail-closed JSON trace parsers, model vocabularies,
 * and deterministic TLC module + config renderers.
 */
import {
  formatTraceModuleName,
  isOneOf,
  isTraceObject,
  ProjectionError,
  projectionFail,
} from "./traceProjectionRunner";

export const LOCAL_TRUST_MODEL_DIRECTORY = "formal/tla/local-trust";
export const MEMBER_IDENTITY_COMMITMENT_MODEL_PATH =
  "formal/tla/local-trust/MemberIdentityCommitment.tla";
export const MEMBER_IDENTITY_CHAIN_MODEL_PATH =
  "formal/tla/local-trust/MemberIdentityChain.tla";

export const COMMITMENT_MODEL_VOCABULARY = [
  "Fields",
  "Original",
  "Bundles",
  "Fingerprint",
  "Projection",
  "MembershipRoot",
  "Receive",
  "Continue",
  "TypeOK",
  "AcceptedBundleIsCommitted",
  "ContinuingIdentityIsImmutable",
  "kind",
  "current",
  "accepted",
  "delivered",
] as const;

export const CHAIN_MODEL_VOCABULARY = [
  "Scenarios",
  "Scenario",
  "Check",
  "Scan",
  "Follow",
  "Expected",
  "TypeOK",
  "OracleMatchesExamples",
  "AdmissionHasRootedIdentity",
  "NoSelfVouch",
  "NoRepeatedSigner",
  "WorkBounded",
  "scenario",
  "status",
  "seen",
  "depth",
] as const;

const KINDS = ["group", "organization"] as const;
const COMMITMENT_ACTIONS = ["Receive", "Continue"] as const;
const OUTCOMES = ["accepted", "refused"] as const;
const BUNDLES = [
  "original",
  "domain",
  "user",
  "signingSuite",
  "signingKey",
  "kemSuite",
  "kemKey",
] as const;
const USERS = ["a", "b", "c", "d"] as const;
const MODEL_SCENARIOS = [
  "direct",
  "transitive",
  "departed",
  "departedBeforeEvent",
  "external",
  "tooDeep",
  "tooLong",
  "removed",
  "readded",
  "forward",
  "unanchored",
  "self",
  "repeated",
  "badTarget",
  "badIntermediate",
  "badAnchor",
  "missingPin",
  "missingPage",
  "unauthorized",
  "observedAnchor",
] as const;
const SCENARIO_PATTERN = /^[a-z][a-z0-9-]*$/;

export type CommitmentBundleVariant = (typeof BUNDLES)[number];
export type MemberIdentityOutcome = (typeof OUTCOMES)[number];

export type CommitmentTraceStep = {
  readonly action: (typeof COMMITMENT_ACTIONS)[number];
  readonly bundle: CommitmentBundleVariant;
  readonly observed: { readonly outcome: MemberIdentityOutcome };
};

export type RecordedCommitmentTrace = {
  readonly model: "MemberIdentityCommitment";
  readonly scenario: string;
  readonly kind: (typeof KINDS)[number];
  readonly steps: readonly CommitmentTraceStep[];
};

export type ChainTraceStep = {
  readonly action: "Admit";
  readonly observed: {
    readonly outcome: MemberIdentityOutcome;
    readonly vouchedUsers: readonly (typeof USERS)[number][];
  };
};

export type RecordedChainTrace = {
  readonly model: "MemberIdentityChain";
  readonly scenario: string;
  readonly modelScenario: (typeof MODEL_SCENARIOS)[number];
  readonly maxDepth: 2 | 4;
  readonly steps: readonly [ChainTraceStep];
};

export { formatTraceModuleName, ProjectionError, projectionFail };

function keysSignature(value: object): string {
  return Object.keys(value).sort().join(",");
}

function parseTraceEnvelope(
  name: string,
  raw: string,
  expectedKeys: string,
  expectedModel: string,
): {
  readonly parsed: object;
  readonly steps: readonly unknown[];
} {
  const parsed: unknown = JSON.parse(raw);
  if (!isTraceObject(parsed) || keysSignature(parsed) !== expectedKeys) {
    projectionFail(`recorded trace ${name} is malformed.`);
  }
  const envelope: {
    readonly model?: unknown;
    readonly scenario?: unknown;
    readonly steps?: unknown;
  } = parsed;
  if (
    envelope.model !== expectedModel ||
    typeof envelope.scenario !== "string" ||
    !SCENARIO_PATTERN.test(envelope.scenario) ||
    !Array.isArray(envelope.steps) ||
    envelope.steps.length === 0
  ) {
    projectionFail(`recorded trace ${name} is malformed.`);
  }
  return { parsed, steps: envelope.steps };
}

function isCommitmentStep(value: unknown): value is CommitmentTraceStep {
  if (
    !isTraceObject(value) ||
    keysSignature(value) !== "action,bundle,observed"
  ) {
    return false;
  }
  const step: {
    readonly action?: unknown;
    readonly bundle?: unknown;
    readonly observed?: unknown;
  } = value;
  if (
    !isOneOf(COMMITMENT_ACTIONS, step.action) ||
    !isOneOf(BUNDLES, step.bundle) ||
    !isTraceObject(step.observed) ||
    keysSignature(step.observed) !== "outcome"
  ) {
    return false;
  }
  const observed: { readonly outcome?: unknown } = step.observed;
  return isOneOf(OUTCOMES, observed.outcome);
}

export function parseRecordedCommitmentTrace(
  name: string,
  raw: string,
): RecordedCommitmentTrace {
  const { parsed, steps } = parseTraceEnvelope(
    name,
    raw,
    "kind,model,scenario,steps",
    "MemberIdentityCommitment",
  );
  const fields: { readonly kind?: unknown } = parsed;
  if (!isOneOf(KINDS, fields.kind) || steps.some((s) => !isCommitmentStep(s))) {
    projectionFail(`recorded trace ${name} is malformed.`);
  }
  return parsed as RecordedCommitmentTrace;
}

export function commitmentBundleFormula(
  bundle: CommitmentBundleVariant,
): string {
  return bundle === "original"
    ? "Original"
    : `[Original EXCEPT !["${bundle}"] = 1]`;
}

export function commitmentStepFormula(step: CommitmentTraceStep): string {
  const actionExpr = `${step.action}(${commitmentBundleFormula(step.bundle)})`;
  return step.observed.outcome === "accepted"
    ? actionExpr
    : `~ENABLED ${actionExpr} /\\ UNCHANGED vars`;
}

export function renderCommitmentTraceModule(
  name: string,
  trace: RecordedCommitmentTrace,
): { readonly cfg: string; readonly module: string } {
  if (trace.steps.length === 0) {
    projectionFail(`trace ${trace.scenario} records no steps.`);
  }
  const lines: string[] = [];
  for (let i = 0; i < trace.steps.length; i += 1) {
    const step = trace.steps[i];
    if (!step) {
      continue;
    }
    const prefix = i === 0 ? "    CASE" : "      []";
    lines.push(`${prefix} step = ${i + 1} -> ${commitmentStepFormula(step)}`);
  }

  const module = `---- MODULE ${name} ----
EXTENDS MemberIdentityCommitment

VARIABLE idx

TraceLen == ${trace.steps.length}

TraceStep(step) ==
${lines.join("\n")}
      [] OTHER -> FALSE

TInit ==
  /\\ Init
  /\\ kind = "${trace.kind}"
  /\\ idx = 0

TNext ==
  \\/ /\\ idx < TraceLen
     /\\ idx' = idx + 1
     /\\ TraceStep(idx + 1)
  \\/ /\\ idx = TraceLen
     /\\ UNCHANGED vars
     /\\ idx' = idx

TSpec == TInit /\\ [][TNext]_<< vars, idx >>
====
`;
  const cfg = `SPECIFICATION TSpec

CONSTANTS
  BindCompleteBundle = TRUE
  BindProjection = TRUE
  CheckContinuingIdentity = TRUE

INVARIANTS TypeOK AcceptedBundleIsCommitted
PROPERTY ContinuingIdentityIsImmutable
`;
  return { cfg, module };
}

function isChainStep(value: unknown): value is ChainTraceStep {
  if (!isTraceObject(value) || keysSignature(value) !== "action,observed") {
    return false;
  }
  const step: { readonly action?: unknown; readonly observed?: unknown } =
    value;
  if (
    step.action !== "Admit" ||
    !isTraceObject(step.observed) ||
    keysSignature(step.observed) !== "outcome,vouchedUsers"
  ) {
    return false;
  }
  const {
    outcome,
    vouchedUsers,
  }: {
    readonly outcome?: unknown;
    readonly vouchedUsers?: unknown;
  } = step.observed;
  if (!isOneOf(OUTCOMES, outcome) || !Array.isArray(vouchedUsers)) {
    return false;
  }
  const unique = new Set(vouchedUsers);
  if (
    unique.size !== vouchedUsers.length ||
    vouchedUsers.some((user) => !isOneOf(USERS, user))
  ) {
    return false;
  }
  return outcome === "accepted"
    ? vouchedUsers.length > 0
    : vouchedUsers.length === 0;
}

export function parseRecordedChainTrace(
  name: string,
  raw: string,
): RecordedChainTrace {
  const { parsed, steps } = parseTraceEnvelope(
    name,
    raw,
    "maxDepth,model,modelScenario,scenario,steps",
    "MemberIdentityChain",
  );
  const fields: {
    readonly modelScenario?: unknown;
    readonly maxDepth?: unknown;
  } = parsed;
  if (
    !isOneOf(MODEL_SCENARIOS, fields.modelScenario) ||
    (fields.maxDepth !== 2 && fields.maxDepth !== 4) ||
    steps.length !== 1 ||
    !isChainStep(steps[0])
  ) {
    projectionFail(`recorded trace ${name} is malformed.`);
  }
  return parsed as RecordedChainTrace;
}

export function renderChainTraceModule(
  name: string,
  trace: RecordedChainTrace,
): { readonly cfg: string; readonly module: string } {
  const { outcome, vouchedUsers } = trace.steps[0].observed;
  const acceptedCheck =
    outcome === "accepted"
      ? `\n     /\\ seen = {${vouchedUsers.map((user) => `"${user}"`).join(", ")}}\n     /\\ depth = ${vouchedUsers.length}`
      : "";

  const module = `---- MODULE ${name} ----
EXTENDS MemberIdentityChain

VARIABLE settled

TInit ==
  /\\ Init
  /\\ scenario = "${trace.modelScenario}"
  /\\ settled = FALSE

TNext ==
  \\/ /\\ ~settled
     /\\ status \\notin {"accepted", "refused"}
     /\\ (Check \\/ Scan \\/ Follow)
     /\\ settled' = FALSE
  \\/ /\\ ~settled
     /\\ status = "${outcome}"${acceptedCheck}
     /\\ UNCHANGED vars
     /\\ settled' = TRUE
  \\/ /\\ settled
     /\\ UNCHANGED << vars, settled >>

TSpec == TInit /\\ [][TNext]_<< vars, settled >>
====
`;
  const cfg = `SPECIFICATION TSpec

CONSTANTS
  MaxDepth = ${trace.maxDepth}
  MaxScan = 4
  CheckPins = TRUE
  CheckAuthority = TRUE
  CheckInterval = TRUE
  CheckHistoricalTime = TRUE
  CheckVisited = TRUE
  CheckSelfAdmission = TRUE
  CheckDepth = TRUE
  CheckScan = TRUE
  RequireSignerCurrent = FALSE
  RefuseAll = FALSE

INVARIANTS TypeOK OracleMatchesExamples AdmissionHasRootedIdentity NoSelfVouch NoRepeatedSigner WorkBounded
`;
  return { cfg, module };
}
