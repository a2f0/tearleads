import { test } from "bun:test";
import { toFingerprint } from "../../primitives/fingerprint";
import { hexToBytes } from "../../primitives/hex";
import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import { encodeDomainPayload } from "../core/canonical";
import type { KeyingCanonicalJson } from "../core/canonicalJsonTypes";
import { fieldProbeCases } from "../core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../core/keyingVectors.testFixtures";
import {
  computeAccessEventBodyHash,
  computeAccessEventHash,
  signAccessEvent,
  verifySignedAccessEvent,
} from "./accessEvent";
import type { AccessEvent, UnsignedAccessEvent } from "./accessEventTypes";

const SIGNING = "accessEventSigningInput";
const HASH = "accessEventHash";
const VERIFY = "verifySignedAccessEvent";

/** A key no signature verifies under: the vectors stop at the signature. */
const SIGNER_PUBLIC_KEY_HEX = "0102030405";
/** Canonical base64 of an ML-DSA-87 signature's length, all zero bytes. */
const SIGNATURE = `${"A".repeat(6168)}AA==`;
const BODY = { action: "grant", grants: [{ level: "read" }] };

const signing = generateSigningSeedAndKeyPair();

/** The fields a probe case replaces in an otherwise valid event. */
function probed(probe: KeyingVectorCase): object {
  const { event } = probe.args;
  return event as object;
}

const unsigned = {
  version: 1,
  eventId: "event-1",
  eventType: "container.grant",
  objectKind: "container",
  objectId: "container-1",
  organizationId: "organization-1",
  previousManifestHash: "ab".repeat(32),
  dependencyManifestHashes: ["cd".repeat(32), "bc".repeat(32)],
  bodyHash: "ef".repeat(32),
  signerUserId: "user-1",
  signerDeviceId: "device-1",
  signerKeyFingerprint: "12".repeat(32),
  signedAt: "2026-04-25T12:00:00.000Z",
};

const EVENT_TYPES: readonly (readonly [string, string])[] = [
  ["attachment.bind", "blob"],
  ["attachment.detach", "blob"],
  ["container.create", "container"],
  ["container.delete", "container"],
  ["container.grant", "container"],
  ["container.move", "container"],
  ["container.recite", "container"],
  ["container.rekey", "container"],
  ["container.revoke", "container"],
  ["document.link", "document"],
  ["document.purge", "document"],
  ["document.unlink", "document"],
];

const UNSIGNED: readonly (readonly [string, unknown])[] = [
  ["an event", unsigned],
  ["a first event", { ...unsigned, previousManifestHash: null }],
  [
    "an event with its keys in another order",
    Object.fromEntries(Object.entries(unsigned).reverse()),
  ],
  ...EVENT_TYPES.flatMap(([eventType, objectKind]) => [
    [`a ${eventType} event`, { ...unsigned, eventType, objectKind }] as const,
    [
      `a ${eventType} event of a container's sibling kind`,
      {
        ...unsigned,
        eventType,
        objectKind: objectKind === "container" ? "document" : "container",
      },
    ] as const,
  ]),
  ["an event of an unknown type", { ...unsigned, eventType: "container.x" }],
  ["an event of an unknown kind", { ...unsigned, objectKind: "folder" }],
  [
    "an event of an unknown type and kind",
    { ...unsigned, eventType: "x", objectKind: "y" },
  ],
  [
    "a mismatched kind and a wrong version",
    { ...unsigned, objectKind: "blob", version: 2 },
  ],
  ["no dependencies", { ...unsigned, dependencyManifestHashes: [] }],
  [
    "a repeated dependency",
    { ...unsigned, dependencyManifestHashes: ["a", "b", "a"] },
  ],
  [
    "dependencies ordered by code unit",
    {
      ...unsigned,
      dependencyManifestHashes: ["\u{1f600}", "￿", "b", "B", "é"],
    },
  ],
  [
    "dependencies that differ by a lone surrogate",
    { ...unsigned, dependencyManifestHashes: ["a\ud800", "a\udc00"] },
  ],
  [
    "a repeated dependency with a lone surrogate",
    { ...unsigned, dependencyManifestHashes: ["a\ud800", "a\ud800"] },
  ],
  [
    "a dependency that is no string and a bad body hash",
    { ...unsigned, dependencyManifestHashes: ["a", 1], bodyHash: "nope" },
  ],
  ["an event id of 128 characters", { ...unsigned, eventId: "e".repeat(128) }],
  ["an event id of 129 characters", { ...unsigned, eventId: "e".repeat(129) }],
  ["an event id with a control", { ...unsigned, eventId: "event\u0007" }],
  ["a device name of 129", { ...unsigned, signerDeviceId: "d".repeat(129) }],
  ["a device name with a newline", { ...unsigned, signerDeviceId: "d\n" }],
  ["a device name with a surrogate", { ...unsigned, signerDeviceId: "\ud800" }],
  [
    "ids of other scripts",
    { ...unsigned, objectId: "é\u{1f600}", signerUserId: "" },
  ],
  [
    "two ids with lone surrogates",
    { ...unsigned, signerUserId: "u\udc00", organizationId: "o\ud800" },
  ],
  [
    "a timestamp before 1970",
    { ...unsigned, signedAt: "1969-12-31T23:59:59.999Z" },
  ],
  [
    "a timestamp without millis",
    { ...unsigned, signedAt: "2026-04-25T12:00:00Z" },
  ],
  ["an event with a signature", { ...unsigned, signature: SIGNATURE }],
  ["an event with an extra key", { ...unsigned, extra: 1 }],
  ["nothing", undefined],
  ["null", null],
  ["an array", [unsigned]],
];

const signed = { ...unsigned, signature: "c2lnbmF0dXJl" };

const SIGNED: readonly (readonly [string, unknown])[] = [
  ["a signed event", signed],
  ["a signed first event", { ...signed, previousManifestHash: null }],
  [
    "a signed event with its keys in another order",
    Object.fromEntries(Object.entries(signed).reverse()),
  ],
  [
    "unsorted and sorted dependencies alike",
    { ...signed, dependencyManifestHashes: ["bc".repeat(32), "cd".repeat(32)] },
  ],
  ["an unsigned event", unsigned],
  ["a signed event with an extra key", { ...signed, extra: 1 }],
  ["a bad kind and no signature", { ...signed, objectKind: "x", signature: 1 }],
  ["a signed id with a lone surrogate", { ...signed, objectId: "o\ud800" }],
  ["nothing", undefined],
];

async function verifyCases(): Promise<KeyingVectorCase[]> {
  const bodyHash = await computeAccessEventBodyHash(BODY);
  const signerKeyFingerprint = await toFingerprint(
    hexToBytes(SIGNER_PUBLIC_KEY_HEX),
  );
  const event = {
    ...unsigned,
    bodyHash,
    signerKeyFingerprint,
    signature: SIGNATURE,
  };
  const inputs: readonly (readonly [string, unknown, unknown])[] = [
    ["an event that reaches its signature", BODY, event],
    [
      "a body with its keys in another order",
      { grants: [{ level: "read" }], action: "grant" },
      event,
    ],
    ["another body", { action: "revoke" }, event],
    ["a body that is a string", "grant", event],
    ["a body that is null", null, event],
    ["no body", undefined, event],
    ["a body with undefined", { action: undefined }, event],
    ["a body with a negative zero", { count: [-0] }, event],
    ["a body with a number that is not finite", [Number.NaN], event],
    ["a body with a lone surrogate", { b: "\ud800", a: "\udc00" }, event],
    ["a body with a map", { map: new Map() }, event],
    ["a bad body and a bad event", { a: undefined }, { ...event, version: 2 }],
    [
      "a bad event and another body",
      { action: "revoke" },
      { ...event, version: 2 },
    ],
    [
      "another body and another signer",
      { action: "revoke" },
      { ...event, signerKeyFingerprint: "00".repeat(32) },
    ],
    [
      "another signer",
      BODY,
      { ...event, signerKeyFingerprint: "00".repeat(32) },
    ],
    [
      "another signer and no signature",
      BODY,
      { ...event, signerKeyFingerprint: "00".repeat(32), signature: "c2ln" },
    ],
    ["a short signature", BODY, { ...event, signature: "c2ln" }],
    ["a signature that is not base64", BODY, { ...event, signature: "!" }],
    [
      "a signature one byte long",
      BODY,
      { ...event, signature: `${SIGNATURE}AAAA` },
    ],
    [
      "a signature with loose padding bits",
      BODY,
      { ...event, signature: `${"A".repeat(6168)}AB==` },
    ],
    [
      "a signature without padding",
      BODY,
      { ...event, signature: SIGNATURE.slice(0, -2) },
    ],
    [
      "a signature with a newline",
      BODY,
      { ...event, signature: `${SIGNATURE}\n` },
    ],
    [
      "a signature with a lone surrogate",
      BODY,
      { ...event, signature: "\ud800" },
    ],
    [
      "a bad signature and an id with a lone surrogate",
      BODY,
      { ...event, signature: "c2ln", objectId: "o\ud800" },
    ],
    ["an id with a lone surrogate", BODY, { ...event, objectId: "o\ud800" }],
    [
      "an event without a signature",
      BODY,
      { ...unsigned, bodyHash, signerKeyFingerprint },
    ],
    ["no event", BODY, undefined],
  ];
  return [
    ...inputs.map(([name, body, value]) => ({
      name: `${VERIFY} of ${name}`,
      op: VERIFY,
      args: { body, event: value, signerPublicKeyHex: SIGNER_PUBLIC_KEY_HEX },
    })),
    ...fieldProbeCases(VERIFY, "event", { signature: SIGNATURE }).map(
      (probe) => ({
        ...probe,
        args: {
          body: BODY,
          event: { ...event, ...probed(probe) },
          signerPublicKeyHex: SIGNER_PUBLIC_KEY_HEX,
        },
      }),
    ),
  ];
}

const structuralCases: KeyingVectorCase[] = [
  ...UNSIGNED.map(([name, value]) => ({
    name: `${SIGNING} of ${name}`,
    op: SIGNING,
    args: { event: value },
  })),
  ...fieldProbeCases(SIGNING, "event", unsigned),
  ...SIGNED.map(([name, value]) => ({
    name: `${HASH} of ${name}`,
    op: HASH,
    args: { event: value },
  })),
  ...fieldProbeCases(HASH, "event", { signature: "c2lnbmF0dXJl" }).map(
    (probe) => ({
      ...probe,
      args: { event: { ...signed, ...probed(probe) } },
    }),
  ),
];

test("access events answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "container/access_event.jsonl",
    [
      "signAccessEvent (what it signs), computeAccessEventHash, and",
      "verifySignedAccessEvent up to its signature.",
      "Recorded from packages/crypto/src/keying/access at 30a318fc7,",
      "before the core replaced it, under Bun 1.4.3.",
    ],
    [...structuralCases, ...(await verifyCases())],
    {
      // What an event is signed over: its normalized fields and their frame.
      [SIGNING]: async (args: { event: UnsignedAccessEvent }) => {
        const { signature: _, ...event } = await signAccessEvent(
          args.event,
          signing.signingPrivateKey,
        );
        const frame = encodeDomainPayload(
          "tearleads.keying.access-event-signing",
          event,
        );
        return { event, frame: new TextDecoder().decode(frame) };
      },
      [HASH]: (args: { event: AccessEvent }) =>
        computeAccessEventHash(args.event),
      [VERIFY]: async (args: {
        body: KeyingCanonicalJson;
        event: AccessEvent;
        signerPublicKeyHex: string;
      }) => {
        const result = await verifySignedAccessEvent({
          body: args.body,
          event: args.event,
          signerPublicKey: hexToBytes(args.signerPublicKeyHex),
        });
        if (!result.ok) throw result.error;
        const { event, body, eventHash } = result.value;
        return { event, body, eventHash };
      },
    },
  );
});
