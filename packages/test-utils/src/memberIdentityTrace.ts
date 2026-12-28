import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Shared trace recording types and writers for projecting implementation runs
 * onto `MemberIdentityCommitment.tla` and `MemberIdentityChain.tla`.
 */

export type MemberIdentityOutcome = "accepted" | "refused";
export type MemberIdentityPrincipalKind = "group" | "organization";
export type MemberIdentityChainUser = "a" | "b" | "c" | "d";

export const MEMBER_IDENTITY_BUNDLE_VARIANTS = [
  "original",
  "domain",
  "user",
  "signingSuite",
  "signingKey",
  "kemSuite",
  "kemKey",
] as const;

export type MemberIdentityBundleVariant =
  (typeof MEMBER_IDENTITY_BUNDLE_VARIANTS)[number];

export type MemberIdentityChainModelScenario =
  | "direct"
  | "transitive"
  | "departed"
  | "departedBeforeEvent"
  | "external"
  | "tooDeep"
  | "tooLong"
  | "removed"
  | "readded"
  | "forward"
  | "unanchored"
  | "self"
  | "repeated"
  | "badTarget"
  | "badIntermediate"
  | "badAnchor"
  | "missingPin"
  | "missingPage"
  | "unauthorized"
  | "observedAnchor";

export interface MemberIdentityCommitmentTraceStep {
  readonly action: "Receive" | "Continue";
  readonly bundle: MemberIdentityBundleVariant;
  readonly observed: { readonly outcome: MemberIdentityOutcome };
}

export interface MemberIdentityCommitmentTrace {
  readonly model: "MemberIdentityCommitment";
  readonly scenario: string;
  readonly kind: MemberIdentityPrincipalKind;
  readonly steps: readonly MemberIdentityCommitmentTraceStep[];
}

export interface MemberIdentityCommitmentTraceRecorder {
  readonly record: (step: MemberIdentityCommitmentTraceStep) => void;
  readonly trace: () => MemberIdentityCommitmentTrace;
}

export interface MemberIdentityChainTrace {
  readonly model: "MemberIdentityChain";
  readonly scenario: string;
  readonly modelScenario: MemberIdentityChainModelScenario;
  readonly maxDepth: 2 | 4;
  readonly steps: readonly [
    {
      readonly action: "Admit";
      readonly observed: {
        readonly outcome: MemberIdentityOutcome;
        readonly vouchedUsers: readonly MemberIdentityChainUser[];
      };
    },
  ];
}

export function createMemberIdentityCommitmentTraceRecorder(
  scenario: string,
  kind: MemberIdentityPrincipalKind,
): MemberIdentityCommitmentTraceRecorder {
  const steps: MemberIdentityCommitmentTraceStep[] = [];
  return {
    record: (step) => {
      steps.push(step);
    },
    trace: () => ({
      model: "MemberIdentityCommitment",
      scenario,
      kind,
      steps: [...steps],
    }),
  };
}

function persistTraceJson(
  envVar: string,
  scenario: string,
  trace: object,
): void {
  const directory = process.env[envVar];
  if (!directory) {
    return;
  }
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, `${scenario}.json`),
    `${JSON.stringify(trace, null, 2)}\n`,
  );
}

export function persistMemberIdentityCommitmentTrace(
  trace: MemberIdentityCommitmentTrace,
): void {
  persistTraceJson(
    "MEMBER_IDENTITY_COMMITMENT_TRACE_DIR",
    trace.scenario,
    trace,
  );
}

export function persistMemberIdentityChainTrace(
  trace: MemberIdentityChainTrace,
): void {
  persistTraceJson("MEMBER_IDENTITY_CHAIN_TRACE_DIR", trace.scenario, trace);
}
