import {
  ADMIN,
  ADMIN_B,
  authorityHead,
  authorityOf,
  beside,
  GRANT_READ,
  GRANT_TWO,
  GRANT_WRITE,
  MEMBER_B,
  type NamedArgs,
  policyWorld,
} from "./principalPolicyVectorCases.testFixtures";
import {
  chainEntry,
  member,
  snapshotOf,
  type VectorEntry,
} from "./principalPolicyVectors.testFixtures";

/** Chains whose entries or links are refused before any signature is read. */
export async function structuralCases(): Promise<NamedArgs[]> {
  const { admin, second, chain } = await policyWorld();
  const keys = [admin];
  const snapshot = (entries: readonly VectorEntry[], extra = {}) => ({
    snapshot: snapshotOf(entries),
    signerPublicKeys: keys,
    ...extra,
  });
  const genesis = await chain({});
  const two = await chain({}, { projection: [ADMIN, MEMBER_B] });
  const [first, successor] = two;
  if (!first || !successor) throw new Error("missing entry");
  const stranger = await chain({ principalId: "group-2" });
  const organization = await chain({ principalType: "organization" });
  const head = authorityHead(3);
  const external = authorityOf([head], ["user-admin"]);
  const named: [string, Record<string, unknown>][] = [
    // The chain's shape.
    ["a current state with no chain behind it", snapshot([successor])],
    [
      "a chain longer than the current version",
      {
        ...snapshot(genesis),
        snapshot: {
          ...snapshotOf(genesis),
          previousStates: [chainEntry(first)],
        },
      },
    ],
    [
      "a chain with a missing entry",
      {
        ...snapshot(two),
        snapshot: { ...snapshotOf(two), previousStates: [null] },
      },
    ],
    [
      "a chain whose first entry is its second",
      {
        ...snapshot(two),
        snapshot: {
          ...snapshotOf(two),
          previousStates: [chainEntry(successor)],
        },
      },
    ],
    [
      "a chain with an entry of another principal",
      snapshot([...stranger, successor]),
    ],
    [
      "a chain with an entry of another principal type",
      snapshot([...organization, successor]),
    ],
    // An entry.
    [
      "a projection with an uppercase fingerprint",
      snapshot([
        beside(first, { projection: [member("user-admin", "admin", "AB")] }),
        successor,
      ]),
    ],
    [
      "a projection with an uppercase fingerprint beside a refused state",
      snapshot(
        await chain({ signed: { keyEpoch: 0 } }, {}).then(([bad, next]) => [
          beside(bad as VectorEntry, {
            projection: [member("user-admin", "admin", "AB")],
          }),
          next as VectorEntry,
        ]),
      ),
    ],
    [
      "a previous state with a key epoch of zero",
      snapshot(await chain({ signed: { keyEpoch: 0 } }, {})),
    ],
    [
      "a previous state with a short key",
      snapshot(await chain({ signed: { encapsulationPublicKey: "AAAA" } }, {})),
    ],
    [
      "a current state with another key's fingerprint",
      snapshot(await chain({ signed: { keyFingerprint: "ab".repeat(32) } })),
    ],
    [
      "a state with another state's hash",
      snapshot(await chain({ unsigned: { stateHash: "ab".repeat(32) } })),
    ],
    [
      "a previous state with another state's hash",
      snapshot(await chain({ unsigned: { stateHash: "ab".repeat(32) } }, {})),
    ],
    [
      "a state changed after it was hashed",
      snapshot(
        await chain({ unsigned: { signedAt: "2026-04-26T13:00:00.000Z" } }),
      ),
    ],
    [
      "a state whose hash is a number",
      snapshot(await chain({ unsigned: { stateHash: 5 } })),
    ],
    [
      "a state with no hash",
      snapshot(await chain({ unsigned: { stateHash: undefined } })),
    ],
    [
      "a state with an uppercase hash",
      snapshot([
        {
          ...first,
          state: {
            ...first.state,
            stateHash: first.state.stateHash.toUpperCase(),
          },
        },
        successor,
      ]),
    ],
    [
      "a projection that names a member twice",
      snapshot([
        beside(genesis[0] as VectorEntry, { projection: [ADMIN, ADMIN] }),
      ]),
    ],
    [
      "a projection with another role than the state's",
      snapshot([
        beside(genesis[0] as VectorEntry, {
          projection: [member("user-admin")],
        }),
      ]),
    ],
    [
      "a projection with a member the state does not count",
      snapshot([
        beside(genesis[0] as VectorEntry, { projection: [ADMIN, MEMBER_B] }),
      ]),
    ],
    [
      "a state whose membership root is of other members",
      snapshot(await chain({ members: [{ userId: "user-x" }] })),
    ],
    [
      "a state that counts more members than its projection",
      snapshot(await chain({ signed: { memberCount: 5 } })),
    ],
    [
      "a grant of another level than there is",
      snapshot([
        beside(genesis[0] as VectorEntry, {
          grants: [
            { containerId: "container-1", accessLevel: "owner" as never },
          ],
        }),
      ]),
    ],
    [
      "two grants on one container",
      snapshot([
        beside(genesis[0] as VectorEntry, {
          grants: [GRANT_READ, GRANT_WRITE],
        }),
      ]),
    ],
    [
      "a grant the state does not commit to",
      snapshot([beside(genesis[0] as VectorEntry, { grants: [GRANT_READ] })]),
    ],
    [
      "a state whose grant is omitted",
      snapshot(
        await chain({ grants: [GRANT_READ] }).then(([entry]) => [
          beside(entry as VectorEntry, { grants: [] }),
        ]),
      ),
    ],
    [
      "a state whose grant has another level",
      snapshot(
        await chain({ grants: [GRANT_READ] }).then(([entry]) => [
          beside(entry as VectorEntry, { grants: [GRANT_WRITE] }),
        ]),
      ),
    ],
    [
      "a state that counts more grants than it has",
      snapshot(
        await chain({ grants: [GRANT_READ], signed: { grantCount: 2 } }),
      ),
    ],
    [
      "a state with another hash and a refused grant",
      snapshot(
        await chain({ unsigned: { stateHash: "ab".repeat(32) } }).then(
          ([entry]) => [
            beside(entry as VectorEntry, { grants: [GRANT_READ, GRANT_WRITE] }),
          ],
        ),
      ),
    ],
    // The first entry.
    ["a first state at key epoch two", snapshot(await chain({ keyEpoch: 2 }))],
    [
      "a first state that follows another",
      snapshot(await chain({ prevStateHash: "ab".repeat(32) })),
    ],
    [
      "a first state with no previous hash at all",
      snapshot(await chain({ prevStateHash: undefined })),
    ],
    [
      "a first state signed by a member who is no admin",
      snapshot(await chain({ projection: [member("user-admin")] })),
    ],
    [
      "a first state signed by a stranger",
      snapshot(await chain({ projection: [ADMIN_B] })),
    ],
    [
      "a first state of an admin that cites an external authority",
      snapshot(await chain({ externalAuthority: head }), {
        externalAuthority: external,
      }),
    ],
    [
      "a first state with no members and no authority",
      snapshot(await chain({ projection: [] })),
    ],
    [
      "a first state with no members that cites no authority",
      snapshot(await chain({ projection: [] }), {
        externalAuthority: external,
      }),
    ],
    [
      "a first state with no members that cites an authority not given",
      snapshot(await chain({ projection: [], externalAuthority: head })),
    ],
    [
      "a first state with no members that cites another head than given",
      snapshot(
        await chain({ projection: [], externalAuthority: authorityHead(4) }),
        {
          externalAuthority: external,
        },
      ),
    ],
    [
      "a first state whose external signer is a member there",
      snapshot(await chain({ projection: [], externalAuthority: head }), {
        externalAuthority: {
          currentHead: head,
          states: [{ head, projection: [member("user-admin")] }],
        },
      }),
    ],
    [
      "a first state with members signed by an external admin",
      snapshot(
        await chain({ projection: [MEMBER_B], externalAuthority: head }),
        {
          externalAuthority: external,
        },
      ),
    ],
    // A successor.
    [
      "a successor that follows another state",
      snapshot(await chain({}, { prevStateHash: "ab".repeat(32) })),
    ],
    [
      "a successor with no previous hash",
      snapshot(await chain({}, { prevStateHash: null })),
    ],
    [
      "a successor signed by one it makes an admin",
      snapshot(
        await chain(
          { projection: [ADMIN, MEMBER_B] },
          {
            projection: [ADMIN, ADMIN_B],
            signerUserId: "user-b",
            signerUserKeyFingerprint: second.signingKeyFingerprint,
          },
        ),
        { signerPublicKeys: [admin, second] },
      ),
    ],
    [
      "a successor of an admin that cites an external authority",
      snapshot(await chain({}, { externalAuthority: head }), {
        externalAuthority: external,
      }),
    ],
    [
      "a successor at a lower key epoch",
      snapshot(
        await chain(
          {},
          { keyEpoch: 2, keyFill: 8 },
          { keyEpoch: 1, keyFill: 6 },
        ),
      ),
    ],
    [
      "a successor two key epochs on",
      snapshot(await chain({}, { keyEpoch: 3, keyFill: 8 })),
    ],
    [
      "a successor with another key at the same epoch",
      snapshot(await chain({}, { keyFill: 8 })),
    ],
    [
      "a successor at a new epoch with the same key",
      snapshot(await chain({}, { keyEpoch: 2 })),
    ],
    [
      "a successor that drops a member at the same epoch",
      snapshot(await chain({ projection: [ADMIN, MEMBER_B] }, {})),
    ],
    [
      "a successor that demotes an admin at the same epoch",
      snapshot(
        await chain(
          { projection: [ADMIN, ADMIN_B] },
          { projection: [ADMIN, MEMBER_B] },
        ),
      ),
    ],
    [
      "a successor that drops a member at a new epoch with the same key",
      snapshot(await chain({ projection: [ADMIN, MEMBER_B] }, { keyEpoch: 2 })),
    ],
    [
      "a successor that drops a grant at the same epoch",
      snapshot(
        await chain(
          { grants: [GRANT_READ, GRANT_TWO] },
          { grants: [GRANT_READ] },
        ),
      ),
    ],
    [
      "a successor that drops a member and a grant at the same epoch",
      snapshot(
        await chain(
          { projection: [ADMIN, MEMBER_B], grants: [GRANT_READ] },
          {},
        ),
      ),
    ],
    [
      "a successor whose continuing member has another identity",
      snapshot(
        await chain(
          { projection: [ADMIN, MEMBER_B] },
          { projection: [ADMIN, member("user-b", "member", "cd")] },
        ),
      ),
    ],
    [
      "a successor that drops a grant and changes a member's identity",
      snapshot(
        await chain(
          { projection: [ADMIN, MEMBER_B], grants: [GRANT_READ] },
          { projection: [ADMIN, member("user-b", "member", "cd")] },
        ),
      ),
    ],
    // The external authority.
    [
      "an authority that holds a head twice",
      snapshot(genesis, {
        externalAuthority: {
          currentHead: head,
          states: [...external.states, ...external.states],
        },
      }),
    ],
    [
      "an authority whose current head is not in its history",
      snapshot(genesis, {
        externalAuthority: {
          currentHead: authorityHead(4),
          states: external.states,
        },
      }),
    ],
    [
      "an authority that holds a head twice behind a chain of the wrong length",
      snapshot([successor], {
        externalAuthority: {
          currentHead: head,
          states: [...external.states, ...external.states],
        },
      }),
    ],
    [
      "citations that go back a version",
      snapshot(
        await chain(
          { projection: [], externalAuthority: authorityHead(3) },
          { projection: [], externalAuthority: authorityHead(2) },
        ),
        {
          externalAuthority: authorityOf(
            [authorityHead(2), authorityHead(3)],
            ["user-admin"],
          ),
        },
      ),
    ],
    [
      "citations that change principal",
      snapshot(
        await chain(
          { projection: [], externalAuthority: authorityHead(3) },
          { projection: [], externalAuthority: authorityHead(4, "admins-2") },
        ),
        {
          externalAuthority: authorityOf(
            [authorityHead(3), authorityHead(4, "admins-2")],
            ["user-admin"],
          ),
        },
      ),
    ],
    [
      "citations of two heads at one version",
      snapshot(
        await chain(
          { projection: [], externalAuthority: authorityHead(3) },
          {
            projection: [],
            externalAuthority: { ...authorityHead(3), keyEpoch: 2 },
          },
        ),
        {
          externalAuthority: authorityOf(
            [authorityHead(3), { ...authorityHead(3), keyEpoch: 2 }],
            ["user-admin"],
          ),
        },
      ),
    ],
  ];
  return named.map(([name, args]) => ({ name, args }));
}
