import { test } from "bun:test";
import { bytesToBase64 } from "@tearleads/encoding";
import { fieldProbeCases } from "../keying/core/keyingVectorProbes.testFixtures";
import {
  expectKeyingVectorFile,
  type KeyingVectorCase,
} from "../keying/core/keyingVectors.testFixtures";
import {
  computePrincipalContainerGrantRoot,
  normalizePrincipalContainerGrants,
} from "./principalContainerGrants";
import {
  computePrincipalMemberEnvelopesRoot,
  normalizePrincipalStateMemberEnvelopes,
} from "./principalMemberEnvelopes";
import {
  computePrincipalMembershipRoot,
  computePrincipalProjectionRoot,
  normalizePrincipalProjectionMembers,
  normalizePrincipalStateMembers,
} from "./principalState";
import type {
  PrincipalContainerGrant,
  PrincipalProjectionMember,
  PrincipalStateMember,
  PrincipalStateMemberEnvelope,
} from "./principalStateTypes";

/*
 * The four collections a principal state commits to: members, the projection,
 * container grants, and member envelopes. Each is recorded through its
 * normalizer and through its root.
 *
 * The core reads a field as the type its TypeScript declares. A value of
 * another type in a field the TypeScript did not check the type of (a user id,
 * a role) is no vector: principalCollectionPort.test.ts pins what the core
 * answers.
 */

type Named = readonly (readonly [string, unknown])[];

/** User ids whose code-unit order is not their code-point or locale order. */
const IDS = ["a-user", "Z-user", "\u{1f600}", "", "é", "", "b"];

const MEMBERS: Named = [
  ["no members", []],
  ["one member", [{ userId: "alice" }]],
  ["members out of order", [{ userId: "bob" }, { userId: "alice" }]],
  ["members of other scripts", IDS.map((userId) => ({ userId }))],
  [
    "members with other fields",
    [
      { userId: "bob", role: "admin" },
      { userId: "alice", joined: 1 },
    ],
  ],
  [
    "one member twice",
    [{ userId: "alice" }, { userId: "bob" }, { userId: "alice" }],
  ],
  ["an id that needs escaping", [{ userId: 'q"\\\u0000 \u007f' }]],
];

const fingerprint = (seed: string) => seed.repeat(32);
const projected = (
  userId: string,
  role = "member",
  seed = "ab",
): Record<string, unknown> => ({
  userId,
  role,
  identityBundleFingerprint: fingerprint(seed),
});

const PROJECTIONS: Named = [
  ["no members", []],
  ["one member", [projected("alice", "admin")]],
  [
    "members out of order",
    [projected("bob"), projected("alice", "admin", "cd")],
  ],
  ["members of other scripts", IDS.map((userId) => projected(userId))],
  ["a role no principal has", [projected("alice", "owner")]],
  [
    "members with other fields and keys in another order",
    [
      { joined: 1, identityBundleFingerprint: fingerprint("ef"), userId: "b" },
      {
        role: "admin",
        userId: "a",
        identityBundleFingerprint: fingerprint("01"),
      },
    ].map((member) => ({ role: "member", ...member })),
  ],
  [
    "one member twice",
    [projected("alice"), projected("bob"), projected("alice", "admin", "cd")],
  ],
  [
    "a refused fingerprint behind a duplicate",
    [
      projected("alice"),
      projected("alice"),
      { ...projected("bob"), identityBundleFingerprint: "AB".repeat(32) },
    ],
  ],
  [
    "a fingerprint and a newline",
    [
      {
        ...projected("alice"),
        identityBundleFingerprint: `${fingerprint("ab")}\n`,
      },
    ],
  ],
];

const granted = (containerId: unknown, accessLevel: unknown = "read") => ({
  containerId,
  accessLevel,
});

const GRANTS: Named = [
  ["no grants", []],
  ["one grant", [granted("container-a", "admin")]],
  [
    "grants out of order",
    [granted("container-b"), granted("container-a", "write"), granted("B")],
  ],
  ["grants of other scripts", IDS.filter(Boolean).map((id) => granted(id))],
  [
    "grants with other fields and keys in another order",
    [
      { accessLevel: "write", containerId: "b", note: 1 },
      { containerId: "a", accessLevel: "read" },
    ],
  ],
  ["one container twice", [granted("a"), granted("b"), granted("a", "write")]],
  ["one grant twice", [granted("a"), granted("a")]],
  ["a level no grant has", [granted("a", "owner")]],
  ["a level in upper case", [granted("a", "READ")]],
  ["an empty container id", [granted("")]],
  [
    "a refused grant behind a duplicate",
    [granted("a"), granted("a"), granted("b", "none")],
  ],
];

const KEM_CIPHERTEXT_BYTES = 1568;
const WRAPPED_KEY_BYTES = 3168 + 16;
const filled = (bytes: number, fill: number) =>
  bytesToBase64(new Uint8Array(bytes).fill(fill));

const enveloped = (userId: string, seed = 1): Record<string, unknown> => ({
  userId,
  userDeviceStateHash: (seed + 16).toString(16).padStart(64, "0"),
  userKeyEpoch: seed,
  memberKeyFingerprint: seed.toString(16).padStart(64, "0"),
  kemCipherText: filled(KEM_CIPHERTEXT_BYTES, seed),
  wrappedKey: filled(WRAPPED_KEY_BYTES, seed),
});

/** An envelope whose identity is accepted and whose ciphertext is refused. */
const shortEnvelope = {
  ...enveloped("alice"),
  kemCipherText: "AAAA",
  wrappedKey: "AAAA",
};

const ENVELOPES: Named = [
  ["no envelopes", []],
  ["one envelope", [enveloped("alice")]],
  ["envelopes out of order", [enveloped("bob", 2), enveloped("Zed", 3)]],
  [
    "an envelope with other fields and keys in another order",
    [
      {
        ...Object.fromEntries(Object.entries(enveloped("alice")).reverse()),
        note: 1,
      },
    ],
  ],
  ["one user twice", [enveloped("alice"), enveloped("alice", 2)]],
  ["an empty user id", [{ ...shortEnvelope, userId: "" }]],
  [
    "users of other scripts",
    IDS.filter(Boolean).map((userId) => ({ ...shortEnvelope, userId })),
  ],
  ["the first key epoch", [{ ...shortEnvelope, userKeyEpoch: 1 }]],
  ["the last key epoch", [{ ...shortEnvelope, userKeyEpoch: 4096 }]],
  ["a key epoch past the last", [{ ...shortEnvelope, userKeyEpoch: 4097 }]],
  [
    "a refused identity sorted ahead of a duplicate",
    [
      { ...shortEnvelope, userId: "b" },
      { ...shortEnvelope, userId: "b" },
      { ...shortEnvelope, userId: "a", userKeyEpoch: 0 },
    ],
  ],
  [
    "a duplicate sorted ahead of a refused identity",
    [
      { ...shortEnvelope, userId: "z", userKeyEpoch: 0 },
      { ...enveloped("b") },
      { ...enveloped("b", 2) },
    ],
  ],
  [
    "a refused ciphertext sorted ahead of a duplicate",
    [
      { ...shortEnvelope, userId: "b" },
      { ...shortEnvelope, userId: "b" },
      { ...shortEnvelope, userId: "a" },
    ],
  ],
  [
    "a ciphertext and a newline",
    [
      {
        ...enveloped("alice"),
        kemCipherText: `${filled(KEM_CIPHERTEXT_BYTES, 1)}\n`,
      },
    ],
  ],
  [
    "a ciphertext one byte short",
    [
      {
        ...enveloped("alice"),
        kemCipherText: filled(KEM_CIPHERTEXT_BYTES - 1, 1),
      },
    ],
  ],
  [
    "a ciphertext one byte long",
    [
      {
        ...enveloped("alice"),
        kemCipherText: filled(KEM_CIPHERTEXT_BYTES + 1, 1),
      },
    ],
  ],
  [
    "a ciphertext without its padding",
    [{ ...shortEnvelope, kemCipherText: "AA" }],
  ],
  [
    "a wrapped key and a newline",
    [
      {
        ...enveloped("alice"),
        wrappedKey: `${filled(WRAPPED_KEY_BYTES, 1)}\n`,
      },
    ],
  ],
  [
    "a wrapped key one byte short",
    [{ ...enveloped("alice"), wrappedKey: filled(WRAPPED_KEY_BYTES - 1, 1) }],
  ],
  [
    "a wrapped key one byte long",
    [{ ...enveloped("alice"), wrappedKey: filled(WRAPPED_KEY_BYTES + 1, 1) }],
  ],
  [
    "a wrapped key with spare bits set",
    [
      {
        ...enveloped("alice"),
        kemCipherText: filled(KEM_CIPHERTEXT_BYTES, 1),
        wrappedKey: "AB==",
      },
    ],
  ],
];

/** The probes that are strings a JSON text can say. */
const WELL_FORMED_STRINGS = new Set([
  "an empty string",
  "a string",
  "a hash",
  "an uppercase hash",
  "a uuid",
  "an uppercase uuid",
  "a version 1 uuid",
]);

/**
 * One case per field of `valid` and probe, with `valid` as the collection's
 * only item. `unchecked` names the fields the TypeScript did not check the
 * type of: only a string is a vector of one.
 */
function itemProbeCases(
  op: string,
  valid: Record<string, unknown>,
  unchecked: readonly string[],
  loneSurrogateAccepted: readonly string[] = [],
): KeyingVectorCase[] {
  return fieldProbeCases(op, "item", valid)
    .filter(({ name }) => {
      const [field = "", ...probe] = name
        .slice(`${op} with `.length)
        .split(" ");
      const named = probe.join(" ");
      return (
        (!unchecked.includes(field) || WELL_FORMED_STRINGS.has(named)) &&
        !(
          loneSurrogateAccepted.includes(field) &&
          named === "a string with a lone surrogate"
        )
      );
    })
    .map(({ name, args: { item } }) => ({ name, op, args: { items: [item] } }));
}

function namedCases(ops: readonly string[], named: Named): KeyingVectorCase[] {
  return ops.flatMap((op) =>
    named.map(([name, items]) => ({
      name: `${op} of ${name}`,
      op,
      args: { items },
    })),
  );
}

const cases: KeyingVectorCase[] = [
  ...namedCases(
    ["normalizePrincipalStateMembers", "computePrincipalMembershipRoot"],
    MEMBERS,
  ),
  ...itemProbeCases("computePrincipalMembershipRoot", { userId: "alice" }, [
    "userId",
  ]),
  ...namedCases(
    ["normalizePrincipalProjectionMembers", "computePrincipalProjectionRoot"],
    PROJECTIONS,
  ),
  ...itemProbeCases("computePrincipalProjectionRoot", projected("alice"), [
    "userId",
    "role",
  ]),
  ...namedCases(
    ["normalizePrincipalContainerGrants", "computePrincipalContainerGrantRoot"],
    GRANTS,
  ),
  ...itemProbeCases(
    "computePrincipalContainerGrantRoot",
    granted("container-a"),
    [],
    ["containerId"],
  ),
  ...namedCases(
    [
      "normalizePrincipalStateMemberEnvelopes",
      "computePrincipalMemberEnvelopesRoot",
    ],
    ENVELOPES,
  ),
  ...itemProbeCases("computePrincipalMemberEnvelopesRoot", shortEnvelope, [
    "userId",
  ]),
];

test("principal collections answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "principal/collections.jsonl",
    [
      "The normalizers and roots of a principal's members, projection,",
      "container grants, and member envelopes.",
      "Recorded from packages/crypto/src/principalState at 30a318fc7, before",
      "the core replaced it, under Bun 1.4.3.",
    ],
    cases,
    {
      normalizePrincipalStateMembers: (args: {
        items: PrincipalStateMember[];
      }) => normalizePrincipalStateMembers(args.items),
      computePrincipalMembershipRoot: (args: {
        items: PrincipalStateMember[];
      }) => computePrincipalMembershipRoot(args.items),
      normalizePrincipalProjectionMembers: (args: {
        items: PrincipalProjectionMember[];
      }) => normalizePrincipalProjectionMembers(args.items),
      computePrincipalProjectionRoot: (args: {
        items: PrincipalProjectionMember[];
      }) => computePrincipalProjectionRoot(args.items),
      normalizePrincipalContainerGrants: (args: {
        items: PrincipalContainerGrant[];
      }) => normalizePrincipalContainerGrants(args.items),
      computePrincipalContainerGrantRoot: (args: {
        items: PrincipalContainerGrant[];
      }) => computePrincipalContainerGrantRoot(args.items),
      normalizePrincipalStateMemberEnvelopes: (args: {
        items: PrincipalStateMemberEnvelope[];
      }) => normalizePrincipalStateMemberEnvelopes(args.items),
      computePrincipalMemberEnvelopesRoot: (args: {
        items: PrincipalStateMemberEnvelope[];
      }) => computePrincipalMemberEnvelopesRoot(args.items),
    },
  );
});
