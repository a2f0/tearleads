import { test } from "bun:test";
import type {
  OrganizationLeaveRequest,
  OrganizationReplacementAuthorization,
} from "@tearleads/validators/util";
import { fieldProbeCases } from "../keying/core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../keying/core/keyingVectors.testFixtures";
import {
  signatureOf,
  withSignaturesSaidTo,
} from "../principalState/principalStateVectors.testFixtures";
import { organizationLeaveRequestSigningBytes } from "./organizationLeaveRequest";
import {
  organizationReplacementSigningBytes,
  verifyOrganizationReplacementAuthorization,
} from "./organizationReplacement";

/*
 * What an organization's two signed requests are signed over, and the
 * verification of a replacement authorization its schema has accepted.
 *
 * A payload that is `undefined` or `null`, or a leave request whose
 * `membersHead` is, is no vector: the TypeScript threw the engine's own
 * `TypeError` there. organizationKeyingPort.test.ts pins what the core
 * answers.
 */

const REPLACEMENT = "organizationReplacementSigningBytes";
const LEAVE = "organizationLeaveRequestSigningBytes";
const VERIFY = "verifyOrganizationReplacementAuthorization";
const VERIFY_REFUSED =
  "verifyOrganizationReplacementAuthorization.signatureRefused";

const SIGNATURE_BYTES = 4627;
const PUBLIC_KEY_BYTES = 2592;

const uuid = (digit: number) =>
  `${String(digit).repeat(8)}-e89b-42d3-a456-426614174000`;

const replacement = {
  replacesOrganizationId: uuid(1),
  organizationId: uuid(2),
  rootContainerId: uuid(3),
  userId: uuid(4),
  organizationStateHash: "a".repeat(64),
  adminGroupId: uuid(5),
  adminGroupStateHash: "b".repeat(64),
  memberGroupId: uuid(6),
  memberGroupStateHash: "c".repeat(64),
  rootManifestHash: "d".repeat(64),
  rootMetadataDocumentId: uuid(7),
  signerDeviceId: "root",
  signerKeyFingerprint: "f".repeat(64),
};

const leave = {
  organizationId: uuid(2),
  userId: uuid(4),
  requestedAt: "2026-04-07T12:00:00.000Z",
  signerDeviceId: "root",
  signerKeyFingerprint: "f".repeat(64),
  membersHead: {
    principalId: uuid(6),
    version: 7,
    keyEpoch: 2,
    stateHash: "c".repeat(64),
    keyFingerprint: "e".repeat(64),
  },
};

const OTHER_SCRIPTS = 'q"\\\u0000 \u007f é\u{1f600}';

/** The probes of `membersHead` the TypeScript read a property of. */
const notNullish = ({ name }: KeyingVectorCase) =>
  !["absent", "undefined", "null"].some(
    (probe) => name === `${LEAVE} with membersHead ${probe}`,
  );

/**
 * Every field of a replacement payload is carried as it is, so each is
 * probed for its absence and four of them with every probe.
 */
const PROBED = new Set([
  "replacesOrganizationId",
  "organizationStateHash",
  "signerDeviceId",
  "signerKeyFingerprint",
]);
const probed = ({ name }: KeyingVectorCase) =>
  name.endsWith(" absent") ||
  PROBED.has(name.slice(`${REPLACEMENT} with `.length).split(" ")[0] ?? "");

/** The verifications that reach a signature. */
const REACH_A_SIGNATURE = new Set([
  "an authorization",
  "an authorization that replaces its own organization",
  "an authorization and a short public key",
]);

const signed = (payload: object, bytes = SIGNATURE_BYTES) => ({
  ...payload,
  signature: signatureOf(bytes),
});

const VERIFICATIONS: readonly (readonly [string, unknown, number])[] = [
  ["an authorization", signed(replacement), PUBLIC_KEY_BYTES],
  [
    "an authorization that replaces its own organization",
    signed({ ...replacement, organizationId: uuid(1) }),
    PUBLIC_KEY_BYTES,
  ],
  [
    "an authorization signed by a named device",
    signed({ ...replacement, signerDeviceId: `${uuid(8)}@${"a".repeat(64)}` }),
    PUBLIC_KEY_BYTES,
  ],
  ["an authorization and a short public key", signed(replacement), 2591],
  ["an authorization and a long public key", signed(replacement), 2593],
  [
    "an authorization with a short signature",
    signed(replacement, SIGNATURE_BYTES - 1),
    PUBLIC_KEY_BYTES,
  ],
  [
    "an authorization with a long signature",
    signed(replacement, SIGNATURE_BYTES + 1),
    PUBLIC_KEY_BYTES,
  ],
  [
    "an authorization whose signature has a newline",
    { ...replacement, signature: `${signatureOf(SIGNATURE_BYTES)}\n` },
    PUBLIC_KEY_BYTES,
  ],
  [
    "an authorization whose signature is not padded",
    {
      ...replacement,
      signature: signatureOf(SIGNATURE_BYTES).replace(/=+$/u, ""),
    },
    PUBLIC_KEY_BYTES,
  ],
  [
    "its own organization and a signature that is not one",
    { ...replacement, organizationId: uuid(1), signature: "c2ln" },
    PUBLIC_KEY_BYTES,
  ],
];

const cases: KeyingVectorCase[] = [
  {
    name: `${REPLACEMENT} of a payload`,
    op: REPLACEMENT,
    args: { payload: replacement },
  },
  {
    name: `${REPLACEMENT} of a payload with its keys in another order`,
    op: REPLACEMENT,
    args: {
      payload: Object.fromEntries(Object.entries(replacement).reverse()),
    },
  },
  {
    name: `${REPLACEMENT} of a payload with other fields`,
    op: REPLACEMENT,
    args: { payload: { ...replacement, signature: "c2ln", unsaid: undefined } },
  },
  {
    name: `${REPLACEMENT} of a payload of other scripts`,
    op: REPLACEMENT,
    args: { payload: { ...replacement, signerDeviceId: OTHER_SCRIPTS } },
  },
  {
    name: `${REPLACEMENT} of an empty payload`,
    op: REPLACEMENT,
    args: { payload: {} },
  },
  ...fieldProbeCases(REPLACEMENT, "payload", replacement).filter(probed),
  { name: `${LEAVE} of a payload`, op: LEAVE, args: { payload: leave } },
  {
    name: `${LEAVE} of a payload with its keys in another order`,
    op: LEAVE,
    args: {
      payload: {
        ...Object.fromEntries(Object.entries(leave).reverse()),
        membersHead: Object.fromEntries(
          Object.entries(leave.membersHead).reverse(),
        ),
      },
    },
  },
  {
    name: `${LEAVE} of a payload with other fields`,
    op: LEAVE,
    args: {
      payload: {
        ...leave,
        signature: "c2ln",
        membersHead: { ...leave.membersHead, principalType: "group" },
      },
    },
  },
  {
    name: `${LEAVE} of a payload of other scripts`,
    op: LEAVE,
    args: { payload: { ...leave, signerDeviceId: OTHER_SCRIPTS } },
  },
  ...fieldProbeCases(LEAVE, "payload", leave).filter(notNullish),
  ...fieldProbeCases(LEAVE, "head", leave.membersHead).map(
    ({ name, op, args: { head } }) => ({
      name: name.replace(" with ", " with a head's "),
      op,
      args: { payload: { ...leave, membersHead: head } },
    }),
  ),
  ...[VERIFY, VERIFY_REFUSED].flatMap((op) =>
    VERIFICATIONS.filter(
      ([name]) => op === VERIFY || REACH_A_SIGNATURE.has(name),
    ).map(([name, authorization, publicKeyBytes]) => ({
      name: `${op} of ${name}`,
      op,
      args: { authorization, publicKeyBytes },
    })),
  ),
];

type ReplacementPayload = Omit<
  OrganizationReplacementAuthorization,
  "signature"
>;
type LeavePayload = Omit<OrganizationLeaveRequest, "signature">;

interface VerifyArgs {
  readonly authorization: unknown;
  readonly publicKeyBytes: number;
}

async function verifyWith(signaturesVerify: boolean, args: VerifyArgs) {
  const { value, asked } = await withSignaturesSaidTo(signaturesVerify, () =>
    verifyOrganizationReplacementAuthorization(
      args.authorization,
      new Uint8Array(args.publicKeyBytes).fill(9),
    ),
  );
  // The verified value is the authorization and a brand JSON does not say.
  return { authorization: JSON.parse(JSON.stringify(value)), asked };
}

test("organization requests answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "principal/organization.jsonl",
    [
      "organizationReplacementSigningBytes and",
      "organizationLeaveRequestSigningBytes, as the text they encode, and",
      "verifyOrganizationReplacementAuthorization with every signature said",
      "to verify and with every one said not to.",
      "Recorded from packages/crypto/src/organization at 30a318fc7, before",
      "the core replaced it, under Bun 1.4.3.",
    ],
    cases,
    {
      [REPLACEMENT]: (args: { payload: ReplacementPayload }) =>
        new TextDecoder().decode(
          organizationReplacementSigningBytes(args.payload),
        ),
      [LEAVE]: (args: { payload: LeavePayload }) =>
        new TextDecoder().decode(
          organizationLeaveRequestSigningBytes(args.payload),
        ),
      [VERIFY]: (args: VerifyArgs) => verifyWith(true, args),
      [VERIFY_REFUSED]: (args: VerifyArgs) => verifyWith(false, args),
    },
  );
});
