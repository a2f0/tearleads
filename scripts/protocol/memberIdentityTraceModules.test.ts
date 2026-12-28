import { expect, test } from "bun:test";
import {
  commitmentBundleFormula,
  commitmentStepFormula,
  formatTraceModuleName,
  ProjectionError,
  parseRecordedChainTrace,
  parseRecordedCommitmentTrace,
  type RecordedChainTrace,
  type RecordedCommitmentTrace,
  renderChainTraceModule,
  renderCommitmentTraceModule,
} from "./memberIdentityTraceModules";

const COMMITMENT_TRACE: RecordedCommitmentTrace = {
  model: "MemberIdentityCommitment",
  scenario: "commitment-group",
  kind: "group",
  steps: [
    {
      action: "Receive",
      bundle: "original",
      observed: { outcome: "accepted" },
    },
    { action: "Receive", bundle: "domain", observed: { outcome: "refused" } },
    {
      action: "Continue",
      bundle: "original",
      observed: { outcome: "accepted" },
    },
    { action: "Continue", bundle: "kemKey", observed: { outcome: "refused" } },
  ],
};

const CHAIN_ACCEPTED: RecordedChainTrace = {
  model: "MemberIdentityChain",
  scenario: "chain-transitive",
  modelScenario: "transitive",
  maxDepth: 2,
  steps: [
    {
      action: "Admit",
      observed: { outcome: "accepted", vouchedUsers: ["b", "c"] },
    },
  ],
};

const CHAIN_REFUSED: RecordedChainTrace = {
  model: "MemberIdentityChain",
  scenario: "chain-readded",
  modelScenario: "readded",
  maxDepth: 2,
  steps: [
    {
      action: "Admit",
      observed: { outcome: "refused", vouchedUsers: [] },
    },
  ],
};

function assertRendered(
  rendered: { readonly module: string; readonly cfg: string },
  moduleSnippets: readonly string[],
  cfgSnippets: readonly string[],
): void {
  for (const snippet of moduleSnippets) {
    expect(rendered.module).toContain(snippet);
  }
  for (const snippet of cfgSnippets) {
    expect(rendered.cfg).toContain(snippet);
  }
}

test("renders MemberIdentityCommitment formulas, module, and cfg", () => {
  expect(commitmentBundleFormula("original")).toBe("Original");
  expect(commitmentBundleFormula("signingKey")).toBe(
    '[Original EXCEPT !["signingKey"] = 1]',
  );
  expect(
    commitmentStepFormula({
      action: "Receive",
      bundle: "original",
      observed: { outcome: "accepted" },
    }),
  ).toBe("Receive(Original)");
  expect(
    commitmentStepFormula({
      action: "Receive",
      bundle: "domain",
      observed: { outcome: "refused" },
    }),
  ).toBe(
    '~ENABLED Receive([Original EXCEPT !["domain"] = 1]) /\\ UNCHANGED vars',
  );
  expect(formatTraceModuleName(COMMITMENT_TRACE, "Negative")).toBe(
    "TraceCommitmentGroupNegative",
  );
  assertRendered(
    renderCommitmentTraceModule("TraceCommitmentGroup", COMMITMENT_TRACE),
    ["EXTENDS MemberIdentityCommitment", 'kind = "group"', "TraceLen == 4"],
    ["BindCompleteBundle = TRUE", "PROPERTY ContinuingIdentityIsImmutable"],
  );
  expect(() =>
    renderCommitmentTraceModule("TraceEmpty", {
      ...COMMITMENT_TRACE,
      steps: [],
    }),
  ).toThrow("records no steps");
});

test("renders accepted and refused MemberIdentityChain trace modules", () => {
  expect(formatTraceModuleName(CHAIN_ACCEPTED, "Negative")).toBe(
    "TraceChainTransitiveNegative",
  );
  assertRendered(
    renderChainTraceModule("TraceChainTransitive", CHAIN_ACCEPTED),
    [
      "EXTENDS MemberIdentityChain",
      'scenario = "transitive"',
      'seen = {"b", "c"}',
      "depth = 2",
    ],
    ["MaxDepth = 2", "AdmissionHasRootedIdentity"],
  );

  const refused = renderChainTraceModule("TraceChainReadded", CHAIN_REFUSED);
  expect(refused.module).toContain('status = "refused"');
  expect(refused.module).not.toContain("seen = {");
});

test("parses commitment and chain traces fail-closed", () => {
  expect(
    parseRecordedCommitmentTrace("good.json", JSON.stringify(COMMITMENT_TRACE))
      .steps,
  ).toHaveLength(4);
  expect(
    parseRecordedChainTrace("ok.json", JSON.stringify(CHAIN_ACCEPTED))
      .modelScenario,
  ).toBe("transitive");
  expect(
    parseRecordedChainTrace("ref.json", JSON.stringify(CHAIN_REFUSED))
      .modelScenario,
  ).toBe("readded");

  for (const candidate of [
    { ...COMMITMENT_TRACE, model: "Other" },
    { ...COMMITMENT_TRACE, scenario: "Bad_Name" },
    { ...COMMITMENT_TRACE, kind: "container" },
    { ...COMMITMENT_TRACE, steps: [] },
    { ...COMMITMENT_TRACE, extra: true },
    {
      ...COMMITMENT_TRACE,
      steps: [
        {
          action: "Receive",
          bundle: "unknownField",
          observed: { outcome: "refused" },
        },
      ],
    },
  ]) {
    expect(() =>
      parseRecordedCommitmentTrace("bad.json", JSON.stringify(candidate)),
    ).toThrow(ProjectionError);
  }

  for (const candidate of [
    { ...CHAIN_ACCEPTED, model: "Other" },
    { ...CHAIN_ACCEPTED, modelScenario: "nonexistent" },
    { ...CHAIN_ACCEPTED, maxDepth: 3 },
    { ...CHAIN_ACCEPTED, steps: [] },
    {
      ...CHAIN_ACCEPTED,
      steps: [
        {
          action: "Admit",
          observed: { outcome: "accepted", vouchedUsers: [] },
        },
      ],
    },
    {
      ...CHAIN_REFUSED,
      steps: [
        {
          action: "Admit",
          observed: { outcome: "refused", vouchedUsers: ["b"] },
        },
      ],
    },
    {
      ...CHAIN_ACCEPTED,
      steps: [
        {
          action: "Admit",
          observed: { outcome: "accepted", vouchedUsers: ["b", "b"] },
        },
      ],
    },
  ]) {
    expect(() =>
      parseRecordedChainTrace("bad.json", JSON.stringify(candidate)),
    ).toThrow(ProjectionError);
  }
});
