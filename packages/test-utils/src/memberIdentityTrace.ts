import {
  createTraceRecorder,
  persistTrace,
  type TraceRecorder,
} from "./traceRecording";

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

interface MemberIdentityCommitmentTraceStep {
  readonly action: "Receive" | "Continue";
  readonly bundle: MemberIdentityBundleVariant;
  readonly observed: { readonly outcome: MemberIdentityOutcome };
}

interface MemberIdentityCommitmentTrace {
  readonly model: "MemberIdentityCommitment";
  readonly scenario: string;
  readonly kind: MemberIdentityPrincipalKind;
  readonly steps: readonly MemberIdentityCommitmentTraceStep[];
}

interface MemberIdentityChainTrace {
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
): TraceRecorder<MemberIdentityCommitmentTrace> {
  return createTraceRecorder((steps) => ({
    model: "MemberIdentityCommitment",
    scenario,
    kind,
    steps,
  }));
}

export function persistMemberIdentityCommitmentTrace(
  trace: MemberIdentityCommitmentTrace,
): void {
  persistTrace("MEMBER_IDENTITY_COMMITMENT_TRACE_DIR", trace);
}

export function persistMemberIdentityChainTrace(
  trace: MemberIdentityChainTrace,
): void {
  persistTrace("MEMBER_IDENTITY_CHAIN_TRACE_DIR", trace);
}
