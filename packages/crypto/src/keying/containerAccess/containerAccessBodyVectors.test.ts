import { test } from "bun:test";
import type { KeyingCanonicalJson } from "../core/canonicalJsonTypes";
import {
  fieldProbeCases,
  namedCases,
} from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
  recordedFrom,
} from "../core/keyingVectors.testFixtures";
import { normalizeContainerAccessEventBody } from "./containerAccess";
import {
  grant,
  groupHead,
  userHead,
} from "./containerAccessVectors.testFixtures";

const OP = "normalizeContainerAccessEventBody";

import { CHANGE_BODIES } from "./containerAccessBodyVectorChanges.testFixtures";
import { CREATE_BODIES } from "./containerAccessBodyVectorCreates.testFixtures";
import {
  create,
  groupGrant,
  KEYS,
  move,
  recite,
  rekey,
  revoke,
  userGrant,
} from "./containerAccessBodyVectorShapes.testFixtures";

const BODIES = [...CREATE_BODIES, ...CHANGE_BODIES];

const nested = (
  base: Record<string, unknown>,
  key: string,
  what: string,
  valid: Record<string, unknown>,
  wrap: (value: unknown) => unknown = (value) => value,
) =>
  fieldProbeCases(OP, "probe", valid).map((probe) => ({
    ...probe,
    name: probe.name.replace(" with ", ` with ${what} `),
    args: {
      body: {
        ...base,
        [key]: wrap(new Map(Object.entries(probe.args)).get("probe")),
      },
    },
  }));

const cases: KeyingVectorCase[] = [
  ...namedCases(OP, BODIES, (body) => ({ body })),
  ...KEYS.flatMap(([name, fields]) =>
    [
      ["create", create],
      ["recite", recite],
      ["rekey", rekey],
    ].map(([type, base]) => ({
      name: `${OP} of a ${type} with ${name}`,
      op: OP,
      args: { body: { ...(base as object), ...(fields as object) } },
    })),
  ),
  ...[create, userGrant, revoke, rekey, recite, move].flatMap((body) =>
    fieldProbeCases(OP, "body", body).map((probe) => ({
      ...probe,
      name: probe.name.replace(" with ", ` with a ${body.eventType}'s `),
    })),
  ),
  ...nested(userGrant, "grant", "a grant's", userGrant.grant),
  ...nested(
    userGrant,
    "referencedUserDeviceHead",
    "a user head's",
    userHead("bob"),
  ),
  ...nested(
    groupGrant,
    "referencedPrincipalHead",
    "a principal head's",
    groupHead("group-1"),
  ),
  ...nested(
    { ...create, directGrants: [], referencedPrincipalHeads: [] },
    "referencedUserDeviceHeads",
    "a listed user head's",
    userHead("alice"),
    (head) => [head],
  ),
  ...nested(
    { ...create, referencedPrincipalHeads: [], referencedUserDeviceHeads: [] },
    "directGrants",
    "a listed grant's",
    grant("user", "alice"),
    (item) => [item],
  ),
];

test("container access event bodies answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "container/container_access_body.jsonl",
    [
      "normalizeContainerAccessEventBody.",
      ...recordedFrom("containerAccess", "f048d88be"),
    ],
    cases,
    {
      [OP]: (args: { body: KeyingCanonicalJson }) =>
        normalizeContainerAccessEventBody(args.body),
    },
  );
});
