import { toFingerprint } from "../../primitives/fingerprint";
import {
  ADMIN,
  ADMIN_B,
  authorityHead,
  authorityOf,
  GRANT_READ,
  GRANT_TWO,
  GRANT_WRITE,
  MEMBER_B,
  type NamedArgs,
  policyWorld,
  type VectorSignerKey,
} from "./principalPolicyVectorCases.testFixtures";
import {
  member,
  snapshotOf,
  type VectorEntry,
} from "./principalPolicyVectors.testFixtures";

/** Refusals of the signer keys, which are read before the chain. */
export async function signerKeyCases(): Promise<NamedArgs[]> {
  const { admin, second, chain, signed } = await policyWorld();
  const genesis = snapshotOf(await chain({}));
  const signedGenesis = snapshotOf(await signed({}));
  const withKeys = (
    signerPublicKeys: readonly VectorSignerKey[],
    snapshot = genesis,
  ) => ({ snapshot, signerPublicKeys });
  const fingerprint = admin.signingKeyFingerprint;
  // SHA-256 of one hundred bytes of nine.
  const shortKeyFingerprint = await toFingerprint(new Uint8Array(100).fill(9));
  const colon = await signed({
    signerUserId: "user",
    signerUserKeyFingerprint: `x:${fingerprint}`,
    projection: [member("user", "admin")],
  });
  const named: [string, Record<string, unknown>, boolean?][] = [
    ["a signer with no user", withKeys([{ ...admin, userId: "" }])],
    [
      "a signer with an uppercase fingerprint",
      withKeys([
        { ...admin, signingKeyFingerprint: fingerprint.toUpperCase() },
      ]),
    ],
    [
      "a signer with a short fingerprint",
      withKeys([{ ...admin, signingKeyFingerprint: fingerprint.slice(1) }]),
    ],
    [
      "a signer with a fingerprint and a newline",
      withKeys([{ ...admin, signingKeyFingerprint: `${fingerprint}\n` }]),
    ],
    ["a signer with an empty key", withKeys([{ ...admin, publicKeyBytes: 0 }])],
    [
      "a signer with another key's fingerprint",
      withKeys([
        { ...admin, signingKeyFingerprint: second.signingKeyFingerprint },
      ]),
    ],
    ["a signer given twice", withKeys([admin, second, admin])],
    [
      "a signer with another key's fingerprint ahead of one with no user",
      withKeys([
        { ...admin, signingKeyFingerprint: second.signingKeyFingerprint },
        { ...second, userId: "" },
      ]),
    ],
    [
      "a signer given twice ahead of one with another key's fingerprint",
      withKeys([
        admin,
        admin,
        { ...second, signingKeyFingerprint: fingerprint },
      ]),
    ],
    ["no signers", withKeys([], signedGenesis)],
    [
      "a signer with two keys",
      withKeys([{ ...second, userId: "user-admin" }, admin], signedGenesis),
      true,
    ],
    [
      "signers the chain does not need",
      withKeys([second, admin], signedGenesis),
      true,
    ],
    [
      "a signer whose key is of another length",
      withKeys(
        [
          {
            ...admin,
            signingKeyFingerprint: shortKeyFingerprint,
            publicKeyBytes: 100,
          },
        ],
        snapshotOf(
          await signed({ signerUserKeyFingerprint: shortKeyFingerprint }),
        ),
      ),
    ],
    [
      "a signer whose user and fingerprint meet at another colon",
      withKeys([{ ...admin, userId: "user:x" }], snapshotOf(colon)),
      true,
    ],
  ];
  return named.map(([name, args, reachesSignatures]) => ({
    name,
    args,
    reachesSignatures,
  }));
}

/** The cases recorded with their signatures said not to verify as well. */
const REFUSED_TOO = new Set([
  "a first state",
  "a member dropped under a new key",
  "an external admin's group with no members",
  "a second admin's successor",
  "a reference with another principal",
  "a reference with another state hash",
]);

/** Chains every structural check accepts, and what their signatures decide. */
export async function signatureCases(): Promise<NamedArgs[]> {
  const { admin, second, chain, signed } = await policyWorld();
  const bySecond = {
    signerUserId: "user-b",
    signerUserKeyFingerprint: second.signingKeyFingerprint,
  };
  const args = (
    entries: readonly VectorEntry[],
    signerPublicKeys: readonly VectorSignerKey[] = [admin],
    extra = {},
  ) => ({ snapshot: snapshotOf(entries), signerPublicKeys, ...extra });
  const head = authorityHead(3);
  const next = authorityHead(4);
  const authority = authorityOf([head, next], ["user-admin"]);
  const twoAdmins = { projection: [ADMIN, ADMIN_B] };
  const unsigned = await chain({}, {});
  const mixed = await signed(twoAdmins, { ...twoAdmins, ...bySecond });
  const [mixedFirst, mixedSecond] = mixed;
  const [unsignedFirst, unsignedSecond] = unsigned;
  if (!mixedFirst || !mixedSecond || !unsignedFirst || !unsignedSecond) {
    throw new Error("missing entry");
  }
  const withSignature = (
    entry: VectorEntry,
    signature: unknown,
  ): VectorEntry => ({
    ...entry,
    state: { ...entry.state, signature: signature as string },
  });
  const signature = mixedFirst.state.signature;
  const accepted: [string, Record<string, unknown>][] = [
    ["a first state", args(await signed({}))],
    [
      "a member added",
      args(await signed({}, { projection: [ADMIN, MEMBER_B] })),
    ],
    [
      "a member dropped under a new key",
      args(
        await signed(
          { projection: [ADMIN, MEMBER_B] },
          { projection: [ADMIN, MEMBER_B] },
          { keyEpoch: 2, keyFill: 8 },
        ),
      ),
    ],
    [
      "a member promoted",
      args(await signed({ projection: [ADMIN, MEMBER_B] }, twoAdmins)),
    ],
    [
      "grants added, changed, and dropped under a new key",
      args(
        await signed(
          { grants: [GRANT_READ] },
          { grants: [GRANT_TWO, GRANT_WRITE] },
          { grants: [], keyEpoch: 2, keyFill: 8 },
        ),
      ),
    ],
    ["an organization", args(await signed({ principalType: "organization" }))],
    [
      "a projection and grants given out of order",
      args(
        await signed({
          projection: [MEMBER_B, ADMIN, member("user-a")],
          grants: [GRANT_TWO, GRANT_READ],
        }),
      ),
    ],
    [
      "an external admin's group with no members",
      args(
        await signed(
          { projection: [], externalAuthority: head },
          { projection: [], externalAuthority: next },
        ),
        [admin],
        { externalAuthority: authority },
      ),
    ],
    [
      "an external admin's successor to an admin's group",
      args(
        await signed(
          { projection: [ADMIN_B], ...bySecond },
          { projection: [ADMIN_B], externalAuthority: head },
        ),
        [admin, second],
        { externalAuthority: authority },
      ),
    ],
    ["a second admin's successor", args(mixed, [admin, second])],
    [
      "a state with other fields",
      args([
        {
          ...mixedFirst,
          state: { ...mixedFirst.state, note: "kept" } as never,
        },
      ]),
    ],
    [
      "ids of other scripts",
      args(
        await signed({
          principalId: "é\u{1f600}",
          projection: [member('quote " backslash \\', "admin")],
          signerUserId: 'quote " backslash \\',
        }),
        [{ ...admin, userId: 'quote " backslash \\' }],
      ),
    ],
    [
      "a reference to the current state",
      args(mixed, [admin, second], {
        expectedReference: { ...mixedSecond.state },
      }),
    ],
    [
      "a reference to an earlier state",
      args(mixed, [admin, second], {
        expectedReference: { ...mixedFirst.state },
      }),
    ],
    [
      "a reference that is null",
      args(mixed, [admin, second], { expectedReference: null }),
    ],
  ];
  const head2 = mixedSecond.state;
  const reference = {
    principalType: head2.principalType,
    principalId: head2.principalId,
    version: head2.version,
    keyEpoch: head2.keyEpoch,
    stateHash: head2.stateHash,
    keyFingerprint: head2.keyFingerprint,
  };
  const referenced = (name: string, change: Record<string, unknown>) =>
    [
      `a reference with another ${name}`,
      args(mixed, [admin, second], {
        expectedReference: { ...reference, ...change },
      }),
    ] as [string, Record<string, unknown>];
  const afterSignatures: [string, Record<string, unknown>][] = [
    referenced("principal", { principalId: "group-2" }),
    referenced("principal type", { principalType: "organization" }),
    referenced("version", { version: 3 }),
    referenced("key epoch", { keyEpoch: 2 }),
    referenced("state hash", { stateHash: "ab".repeat(32) }),
    referenced("key fingerprint", { keyFingerprint: "ab".repeat(32) }),
    referenced("version of an earlier state's", { version: 1 }),
  ];
  const beforeMathematics: [string, Record<string, unknown>][] = [
    ["states with no signature", args(unsigned)],
    ["a second signer whose key is not given", args(mixed)],
    [
      "a signer named by another fingerprint",
      args(
        await signed({
          signerUserKeyFingerprint: second.signingKeyFingerprint,
        }),
      ),
    ],
    [
      "a state with no signature ahead of a signer with no key",
      args([withSignature(mixedFirst, "c2ln"), mixedSecond]),
    ],
    [
      "a signer with no key ahead of a state with no signature",
      args([mixedFirst, withSignature(mixedSecond, "c2ln")], [second]),
    ],
    [
      "a signature and a newline",
      args([withSignature(mixedFirst, `${signature}\n`)]),
    ],
    [
      "a signature that is not padded",
      args([withSignature(mixedFirst, signature.replace(/=+$/u, ""))]),
    ],
    [
      "a signature with spare bits set",
      args([withSignature(mixedFirst, `${signature.slice(0, -3)}V==`)]),
    ],
    [
      "a signature a byte long",
      args([withSignature(mixedFirst, `${signature}AAAA`)]),
    ],
    ["a signature that is a number", args([withSignature(mixedFirst, 5)])],
    ["a signature that is null", args([withSignature(mixedFirst, null)])],
    [
      "a state with no signature property",
      args([withSignature(mixedFirst, undefined)]),
    ],
  ];
  return [
    ...accepted.map(([name, value]) => ({
      name,
      args: value,
      reachesSignatures: REFUSED_TOO.has(name),
    })),
    ...afterSignatures.map(([name, value]) => ({
      name,
      args: value,
      reachesSignatures: REFUSED_TOO.has(name),
    })),
    ...beforeMathematics.map(([name, value]) => ({ name, args: value })),
  ];
}
