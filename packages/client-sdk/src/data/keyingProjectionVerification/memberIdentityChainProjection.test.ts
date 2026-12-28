import { beforeAll, expect, test } from "bun:test";
import {
  type MemberIdentityChainModelScenario,
  type MemberIdentityChainUser,
  type MemberIdentityOutcome,
  persistMemberIdentityChainTrace,
} from "@tearleads/test-utils";
import {
  type ChainEventSpec,
  type ChainPeopleSet,
  type ChainScenarioSpec,
  createChainPeopleSet,
  runChainScenario,
} from "../../../test/helpers/data/memberIdentityChainHarness";

/**
 * Projects runs of the real Rust `tearleads-engine-wasm` roster-vouched
 * recipient admission path (`remoteContainerMutation` `share` ->
 * `refuse_unknown_person` -> `verify_roster_vouched_recipient`) onto
 * `formal/tla/local-trust/MemberIdentityChain.tla`.
 *
 * Covers 19 of the model's 20 named scenarios (all 5 primary positive cases,
 * `tooDeep` under `MaxDepth = 4` where production's 64-depth cap accepts the
 * 3-hop chain, and all 13 security/cycle/pin/authority/missing-evidence
 * refusal cases; only `tooLong`, which models a 4-entry toy scan cap vs
 * production's 512-page cap, is outside runtime parity). Replayed through TLC
 * by `scripts/protocol/checkMemberIdentityProjection.ts`.
 */

const BASE_CHAIN: readonly ChainEventSpec[] = [
  { members: ["a"], signer: "a" },
  { members: ["a", "b"], signer: "a" },
  { members: ["a", "b", "c"], signer: "b" },
  { members: ["a", "b", "c", "d"], signer: "c" },
];

interface ProjectionCase {
  readonly scenario: string;
  readonly modelScenario: MemberIdentityChainModelScenario;
  readonly maxDepth: 2 | 4;
  readonly expectedOutcome: MemberIdentityOutcome;
  readonly expectedVouched: readonly MemberIdentityChainUser[];
  readonly expectedStatus: string | null;
  readonly expectedIncidentCode: string | null;
  readonly expectedErrorContains?: string;
  readonly spec: ChainScenarioSpec;
}

const CASES: readonly ProjectionCase[] = [
  {
    scenario: "chain-direct",
    modelScenario: "direct",
    maxDepth: 2,
    expectedOutcome: "accepted",
    expectedVouched: ["b"],
    expectedStatus: "already_so",
    expectedIncidentCode: null,
    spec: {
      admins: ["a"],
      history: [
        { members: ["a"], signer: "a" },
        { members: ["a", "b"], signer: "a" },
      ],
      target: "b",
      linkRoots: ["a"],
    },
  },
  {
    scenario: "chain-transitive",
    modelScenario: "transitive",
    maxDepth: 2,
    expectedOutcome: "accepted",
    expectedVouched: ["b", "c"],
    expectedStatus: "already_so",
    expectedIncidentCode: null,
    spec: {
      admins: ["a"],
      history: BASE_CHAIN,
      target: "c",
      linkRoots: ["a"],
    },
  },
  {
    scenario: "chain-departed",
    modelScenario: "departed",
    maxDepth: 2,
    expectedOutcome: "accepted",
    expectedVouched: ["b", "c"],
    expectedStatus: "already_so",
    expectedIncidentCode: null,
    spec: {
      admins: ["a"],
      history: [
        { members: ["a"], signer: "a" },
        { members: ["a", "b"], signer: "a" },
        { members: ["a", "b", "c"], signer: "b" },
        { members: ["c"], signer: "a" },
      ],
      target: "c",
      linkRoots: ["a"],
    },
  },
  {
    scenario: "chain-departed-before-event",
    modelScenario: "departedBeforeEvent",
    maxDepth: 2,
    expectedOutcome: "accepted",
    expectedVouched: ["b", "c"],
    expectedStatus: "already_so",
    expectedIncidentCode: null,
    spec: {
      admins: ["a", "b"],
      history: [
        { members: ["a"], signer: "a" },
        { members: ["a", "b"], signer: "a" },
        { members: ["a"], signer: "a" },
        { members: ["c"], signer: "b", useExternalAuthority: true },
      ],
      target: "c",
      linkRoots: ["a"],
    },
  },
  {
    scenario: "chain-external",
    modelScenario: "external",
    maxDepth: 2,
    expectedOutcome: "accepted",
    expectedVouched: ["b"],
    expectedStatus: "already_so",
    expectedIncidentCode: null,
    spec: {
      admins: ["a"],
      history: [
        { members: [], signer: "a", useExternalAuthority: true },
        { members: ["b"], signer: "a", useExternalAuthority: true },
      ],
      target: "b",
      linkRoots: ["a"],
    },
  },
  {
    scenario: "chain-too-deep-deeper",
    modelScenario: "tooDeep",
    maxDepth: 4,
    expectedOutcome: "accepted",
    expectedVouched: ["b", "c", "d"],
    expectedStatus: "already_so",
    expectedIncidentCode: null,
    spec: {
      admins: ["a"],
      history: BASE_CHAIN,
      target: "d",
      linkRoots: ["a"],
    },
  },
  {
    scenario: "chain-removed",
    modelScenario: "removed",
    maxDepth: 2,
    expectedOutcome: "refused",
    expectedVouched: [],
    expectedStatus: "unvouched",
    expectedIncidentCode: null,
    spec: {
      admins: ["a"],
      history: [
        { members: ["a"], signer: "a" },
        { members: ["a", "b"], signer: "a" },
        { members: ["a"], signer: "a" },
      ],
      target: "b",
      linkRoots: ["a"],
    },
  },
  {
    scenario: "chain-readded",
    modelScenario: "readded",
    maxDepth: 2,
    expectedOutcome: "refused",
    expectedVouched: [],
    expectedStatus: "unvouched",
    expectedIncidentCode: null,
    spec: {
      admins: ["a", "b"],
      history: [
        { members: ["a", "c"], signer: "a" },
        { members: ["a"], signer: "a" },
        { members: ["a", "b", "c"], signer: "b", useExternalAuthority: true },
      ],
      target: "c",
      linkRoots: ["a"],
    },
  },
  {
    scenario: "chain-forward",
    modelScenario: "forward",
    maxDepth: 2,
    expectedOutcome: "refused",
    expectedVouched: [],
    expectedStatus: "unvouched",
    expectedIncidentCode: null,
    spec: {
      admins: ["a", "c"],
      history: [
        { members: ["a"], signer: "a" },
        { members: ["a", "b"], signer: "c", useExternalAuthority: true },
        { members: ["a", "b", "c"], signer: "a" },
      ],
      target: "b",
      linkRoots: ["a"],
    },
  },
  {
    scenario: "chain-unanchored",
    modelScenario: "unanchored",
    maxDepth: 2,
    expectedOutcome: "refused",
    expectedVouched: [],
    expectedStatus: "unvouched",
    expectedIncidentCode: null,
    spec: {
      admins: ["b", "c"],
      history: [
        { members: ["b", "c"], signer: "c" },
        { members: ["b", "c", "d"], signer: "b" },
      ],
      target: "d",
      linkRoots: ["a"],
    },
  },
  {
    scenario: "chain-self",
    modelScenario: "self",
    maxDepth: 2,
    expectedOutcome: "refused",
    expectedVouched: [],
    expectedStatus: "unvouched",
    expectedIncidentCode: null,
    spec: {
      admins: ["a", "b"],
      history: [
        { members: ["a"], signer: "a" },
        { members: ["a", "b"], signer: "b", useExternalAuthority: true },
      ],
      target: "b",
      linkRoots: ["a"],
    },
  },
  {
    scenario: "chain-repeated",
    modelScenario: "repeated",
    maxDepth: 2,
    expectedOutcome: "refused",
    expectedVouched: [],
    expectedStatus: "unvouched",
    expectedIncidentCode: null,
    spec: {
      admins: ["a"],
      history: [
        { members: ["a"], signer: "a" },
        { members: ["a", "b"], signer: "a" },
        { members: ["a", "c"], signer: "b" },
        { members: ["a", "b", "c"], signer: "c" },
      ],
      target: "b",
      linkRoots: ["a"],
    },
  },
  {
    scenario: "chain-bad-target",
    modelScenario: "badTarget",
    maxDepth: 2,
    expectedOutcome: "refused",
    expectedVouched: [],
    expectedStatus: "refused",
    expectedIncidentCode: "hash_mismatch",
    spec: {
      admins: ["a"],
      history: BASE_CHAIN,
      target: "c",
      linkRoots: ["a"],
      corruptedIdentityFor: "c",
    },
  },
  {
    scenario: "chain-bad-intermediate",
    modelScenario: "badIntermediate",
    maxDepth: 2,
    expectedOutcome: "refused",
    expectedVouched: [],
    expectedStatus: "refused",
    expectedIncidentCode: "hash_mismatch",
    spec: {
      admins: ["a"],
      history: BASE_CHAIN,
      target: "c",
      linkRoots: ["a"],
      corruptedIdentityFor: "b",
    },
  },
  {
    scenario: "chain-bad-anchor",
    modelScenario: "badAnchor",
    maxDepth: 2,
    expectedOutcome: "refused",
    expectedVouched: [],
    expectedStatus: "refused",
    expectedIncidentCode: "hash_mismatch",
    spec: {
      admins: ["a"],
      history: BASE_CHAIN,
      target: "c",
      linkRoots: ["a"],
      corruptedRecoveryFor: "a",
    },
  },
  {
    scenario: "chain-missing-pin",
    modelScenario: "missingPin",
    maxDepth: 2,
    expectedOutcome: "refused",
    expectedVouched: [],
    expectedStatus: "refused",
    expectedIncidentCode: "missing_dependency",
    spec: {
      admins: ["a"],
      history: BASE_CHAIN,
      target: "c",
      linkRoots: ["a"],
      missingIdentityFor: "b",
    },
  },
  {
    scenario: "chain-missing-page",
    modelScenario: "missingPage",
    maxDepth: 2,
    expectedOutcome: "refused",
    expectedVouched: [],
    expectedStatus: null,
    expectedIncidentCode: null,
    expectedErrorContains: "missing history page at version 2",
    spec: {
      admins: ["a"],
      history: BASE_CHAIN,
      target: "c",
      linkRoots: ["a"],
      omitHistoryVersion: 2,
    },
  },
  {
    scenario: "chain-unauthorized",
    modelScenario: "unauthorized",
    maxDepth: 2,
    expectedOutcome: "refused",
    expectedVouched: [],
    expectedStatus: "refused",
    expectedIncidentCode: "unauthorized",
    spec: {
      admins: ["a"],
      history: [
        { members: ["a"], admins: ["a"], signer: "a" },
        { members: ["a", "b"], admins: ["a"], signer: "a" },
        { members: ["a", "b", "c"], admins: ["a"], signer: "b" },
      ],
      target: "c",
      linkRoots: ["a"],
    },
  },
  {
    scenario: "chain-observed-anchor",
    modelScenario: "observedAnchor",
    maxDepth: 2,
    expectedOutcome: "refused",
    expectedVouched: [],
    expectedStatus: "unvouched",
    expectedIncidentCode: null,
    spec: {
      admins: ["a"],
      history: BASE_CHAIN,
      target: "c",
      linkRoots: [],
      observedRoots: ["a"],
    },
  },
];

let peopleSet: ChainPeopleSet;

beforeAll(async () => {
  peopleSet = await createChainPeopleSet();
});

for (const item of CASES) {
  test(`MemberIdentityChain projection: ${item.modelScenario} (${item.expectedOutcome})`, async () => {
    const result = await runChainScenario(peopleSet, item.spec);
    expect(result.outcome).toBe(item.expectedOutcome);
    expect(result.vouchedUsers).toEqual([...item.expectedVouched]);
    expect(result.status).toBe(item.expectedStatus);
    expect(result.incidentCode).toBe(item.expectedIncidentCode);
    if (item.expectedErrorContains !== undefined) {
      expect(result.error).toContain(item.expectedErrorContains);
    } else {
      expect(result.error).toBeNull();
    }
    persistMemberIdentityChainTrace({
      model: "MemberIdentityChain",
      scenario: item.scenario,
      modelScenario: item.modelScenario,
      maxDepth: item.maxDepth,
      steps: [
        {
          action: "Admit",
          observed: {
            outcome: result.outcome,
            vouchedUsers: result.vouchedUsers,
          },
        },
      ],
    });
  });
}
