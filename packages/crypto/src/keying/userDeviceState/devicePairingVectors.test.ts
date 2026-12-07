import { test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { bytesToBase64 } from "@tearleads/encoding";
import { generateUserDeviceKeys } from "../../identity/userDeviceKeys";
import {
  fieldProbeCases,
  PROBES,
} from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import {
  computeDevicePairingApprovalTag,
  formatDevicePairingSasCode,
  formatDevicePairingToken,
  parseDevicePairingToken,
  signDevicePairingRequest,
  verifyDevicePairingApprovalTag,
  verifyDevicePairingRequest,
} from "./devicePairing";
import { flipLastBase64Byte } from "./userDeviceState.testFixtures";

const FILE = "device/pairing.jsonl";
const PARSE = "parseDevicePairingToken";
const FORMAT = "formatDevicePairingToken";
const SAS = "formatDevicePairingSasCode";
const REQUEST = "verifyDevicePairingRequest";
const TAG = "computeDevicePairingApprovalTag";
const VERIFY_TAG = "verifyDevicePairingApprovalTag";

type Request = Parameters<typeof verifyDevicePairingRequest>[0];
type Token = Parameters<typeof formatDevicePairingToken>[0];
type Approval = Parameters<typeof verifyDevicePairingApprovalTag>[0];

const PAIRING_ID = "0123456789abcdef0123456789abcdef";
const NONCE = "fedcba9876543210fedcba9876543210";
const COMMITMENT = "ab".repeat(32);
const TOKEN = `tearleads-pair:v1:${PAIRING_ID}:${NONCE}:${COMMITMENT}`;

/**
 * A signed pairing request. Its keys are random, so it is made once: a later
 * run reads it back from the first vector of the recorded file.
 */
function signedRequest(): Request {
  const path = resolve(
    import.meta.dir,
    "../../../../core/crates/tearleads-core/src/keying/vectors",
    FILE,
  );
  if (existsSync(path)) {
    const first = readFileSync(path, "utf8")
      .split("\n")
      .find((line) => line.startsWith("{"));
    return JSON.parse(first ?? "").args.request;
  }
  const device = generateUserDeviceKeys();
  return {
    deviceId: device.deviceId,
    signingPublicKey: bytesToBase64(device.signingKeyPair.signingPublicKey),
    encapsulationPublicKey: bytesToBase64(
      device.encapsulationKeyPair.publicKey,
    ),
    selfSignature: signDevicePairingRequest({
      deviceId: device.deviceId,
      signingPrivateKey: device.signingKeyPair.signingPrivateKey,
      signingPublicKey: device.signingKeyPair.signingPublicKey,
      encapsulationPublicKey: device.encapsulationKeyPair.publicKey,
    }),
  };
}

function named(
  op: string,
  argument: string,
  values: Record<string, unknown>,
): KeyingVectorCase[] {
  return Object.entries(values).map(([name, value]) => ({
    name: `${op} of ${name}`,
    op,
    args: { [argument]: value },
  }));
}

function requestCases(request: Request): KeyingVectorCase[] {
  // A request whose long fields are short: enough to probe each field's kind.
  const short = {
    deviceId: request.deviceId,
    signingPublicKey: "c2lnbmluZw==",
    encapsulationPublicKey: "ZW5jYXBzdWxhdGlvbg==",
    selfSignature: "c2ln",
  };
  return [
    // First, so that a later run can read the signed request back.
    ...named(REQUEST, "request", {
      "a signed request": request,
      "a request for another device": {
        ...request,
        deviceId: "123e4567-e89b-42d3-a456-426614174000",
      },
      "a request with a forged signature": {
        ...request,
        selfSignature: flipLastBase64Byte(request.selfSignature),
      },
      "a request whose signature ends in a newline": {
        ...request,
        selfSignature: `${request.selfSignature}\n`,
      },
      "a request with its keys swapped": {
        ...request,
        signingPublicKey: request.encapsulationPublicKey,
        encapsulationPublicKey: request.signingPublicKey,
      },
      "a request with a short encapsulation key": {
        ...request,
        encapsulationPublicKey: "AAAA",
      },
      "a request for a device id with a lone surrogate": {
        ...request,
        deviceId: "\ud800",
      },
      "a request with an extra field": { ...short, extra: 1 },
    }),
    ...fieldProbeCases(REQUEST, "request", short),
  ];
}

function tokenCases(): KeyingVectorCase[] {
  const token: Token = {
    version: 1,
    pairingId: PAIRING_ID,
    pairingNonceHex: NONCE,
    commitmentHex: COMMITMENT,
  };
  const raws: Record<string, string> = {
    "a token": TOKEN,
    "a token in uppercase hex": TOKEN.replace(
      PAIRING_ID,
      PAIRING_ID.toUpperCase(),
    ),
    "a token with an uppercase prefix": TOKEN.toUpperCase(),
    "a token between spaces": `  ${TOKEN}\t\n`,
    "a token after a byte order mark": `﻿${TOKEN} `,
    "a token after a next-line character": `\u0085${TOKEN}`,
    "a token after an ideographic space": `　${TOKEN} `,
    "a token of another version": TOKEN.replace(":v1:", ":v2:"),
    "a token with a part too many": `${TOKEN}:00`,
    "a token with a part too few": TOKEN.slice(0, TOKEN.lastIndexOf(":")),
    "a token with a short pairing id": TOKEN.replace(
      PAIRING_ID,
      PAIRING_ID.slice(1),
    ),
    "a token with a long nonce": TOKEN.replace(NONCE, `${NONCE}0`),
    "a token with a letter that is no hex digit": TOKEN.replace("ab", "ag"),
    "a token with a fullwidth digit": TOKEN.replace("0123", "０123"),
    "a token with a Kelvin sign": TOKEN.replace("ab", "Kb"),
    "a token with a space inside": TOKEN.replace(":fed", ": fed"),
    "a token with a lone surrogate": `${TOKEN.slice(0, -1)}\ud800`,
    "an empty string": "",
    "only the prefix": "tearleads-pair:v1:",
  };
  const tokens: Record<string, unknown> = {
    "a token": token,
    "a token in uppercase between spaces": {
      ...token,
      pairingId: ` ${PAIRING_ID.toUpperCase()} `,
      commitmentHex: `${COMMITMENT.toUpperCase()}\n`,
    },
    "a token with a short commitment": { ...token, commitmentHex: "ab" },
    "a token with a nonce that is no hex": {
      ...token,
      pairingNonceHex: "z".repeat(32),
    },
    "a token of another version": { ...token, version: 2 },
  };
  const sas: Record<string, string> = {
    "all zero bits": "00".repeat(32),
    "all one bits": "ff".repeat(32),
    "a commitment": `08864298e8${"00".repeat(27)}`,
    "another commitment": `84653a56d7${"ab".repeat(27)}`,
    "a commitment in uppercase between spaces": ` ${COMMITMENT.toUpperCase()} `,
    "a short commitment": "ab".repeat(31),
    "a commitment that is no hex": "g".repeat(64),
    "a commitment with a lone surrogate": `\ud800${"a".repeat(63)}`,
  };
  return [
    ...named(PARSE, "raw", raws),
    ...named(FORMAT, "token", tokens),
    ...named(SAS, "commitmentHex", sas),
  ];
}

function approvalCases(): KeyingVectorCase[] {
  const payload = {
    pairingId: PAIRING_ID,
    userId: "123e4567-e89b-42d3-a456-426614174000",
    rootSigningPublicKey: "cm9vdCBzaWduaW5n",
    rootRecoveryPublicKey: "cm9vdCByZWNvdmVyeQ==",
    headStateHash: "cd".repeat(32),
    pairingNonceHex: NONCE,
  };
  const approvalTag = computeDevicePairingApprovalTag(payload);
  const approval: Approval = { ...payload, approvalTag };
  const tagged: Record<string, unknown> = {
    "an approval": payload,
    "an approval under an uppercase nonce between spaces": {
      ...payload,
      pairingNonceHex: ` ${NONCE.toUpperCase()}\n`,
    },
    "an approval under a short nonce": { ...payload, pairingNonceHex: "ab" },
    "an approval of a head hash with a lone surrogate": {
      ...payload,
      headStateHash: "\ud800",
    },
    "an approval with other fields": { ...payload, extra: 1, approvalTag: "x" },
  };
  const verified: Record<string, unknown> = {
    "an approval": approval,
    "an approval with its tag in uppercase between spaces": {
      ...approval,
      approvalTag: ` ${approvalTag.toUpperCase()} `,
    },
    "an approval of another head": {
      ...approval,
      headStateHash: "ef".repeat(32),
    },
    "an approval under another nonce": {
      ...approval,
      pairingNonceHex: PAIRING_ID,
    },
    "an approval with another tag": { ...approval, approvalTag: COMMITMENT },
    "an approval with a short tag": { ...approval, approvalTag: "ab" },
    "an approval under a nonce that is no hex": {
      ...approval,
      pairingNonceHex: "z".repeat(32),
    },
    "an approval of a user id with a lone surrogate": {
      ...approval,
      userId: "\ud800",
    },
  };
  const scalars = PROBES.filter(([name]) =>
    ["undefined", "null", "one", "an object"].includes(name),
  );
  return [
    ...named(TAG, "approval", tagged),
    ...named(VERIFY_TAG, "approval", verified),
    ...fieldProbeCases(TAG, "approval", payload).filter(
      ({ name }) =>
        !name.includes("pairingNonceHex") || name.endsWith("a string"),
    ),
    ...scalars.map(([name, probe]) => ({
      name: `${VERIFY_TAG} with headStateHash ${name}`,
      op: VERIFY_TAG,
      args: { approval: { ...approval, headStateHash: probe } },
    })),
  ];
}

test("device pairing answers as its recorded vectors say", async () => {
  await expectKeyingVectorFile(
    FILE,
    [
      "parseDevicePairingToken, formatDevicePairingToken,",
      "formatDevicePairingSasCode, verifyDevicePairingRequest,",
      "computeDevicePairingApprovalTag, and verifyDevicePairingApprovalTag.",
      "Recorded from packages/crypto/src/keying/userDeviceState/devicePairing.ts",
      "at 18c966a84, before the core replaced it, under Bun 1.4.3.",
    ],
    [...requestCases(signedRequest()), ...tokenCases(), ...approvalCases()],
    {
      [REQUEST]: (args: { request: Request }) =>
        verifyDevicePairingRequest(args.request),
      [PARSE]: (args: { raw: string }) => parseDevicePairingToken(args.raw),
      [FORMAT]: (args: { token: Token }) =>
        formatDevicePairingToken(args.token),
      [SAS]: (args: { commitmentHex: string }) =>
        formatDevicePairingSasCode(args.commitmentHex),
      [TAG]: (args: { approval: Approval }) =>
        computeDevicePairingApprovalTag(args.approval),
      [VERIFY_TAG]: (args: { approval: Approval }) =>
        verifyDevicePairingApprovalTag(args.approval),
    },
  );
});
