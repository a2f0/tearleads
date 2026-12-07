import { test } from "bun:test";
import { expectKeyingVectorFile } from "../core/keyingVectors.testFixtures";
import { verifyPrincipalPolicyBundle } from "./principalPolicy";
import type { PrincipalPolicyBundle } from "./principalPolicyTypes";
import {
  ADMIN,
  ADMIN_B,
  authorityHead,
  authorityOf,
  beside,
  casesOf,
  type NamedArgs,
  policyWorld,
  recorded,
  type VectorSignerKey,
} from "./principalPolicyVectorCases.testFixtures";
import {
  bundleOf,
  envelopeOf,
  publicKeyOf,
  type VectorEntry,
  withPolicySignaturesSaidTo,
} from "./principalPolicyVectors.testFixtures";

const BUNDLE = "verifyPrincipalPolicyBundle";

const ADMIN_ENVELOPE = envelopeOf("user-admin");
const WITH_ENVELOPE = { envelopes: [ADMIN_ENVELOPE] };

/** The cases recorded with their signatures said not to verify as well. */
const REFUSED_TOO = new Set([
  "a first state",
  "a payload the state does not commit to",
  "a checkpoint ahead of the state",
]);

function checkpointOf(
  entry: VectorEntry,
  change: Record<string, unknown> = {},
) {
  return {
    principalType: entry.state.principalType,
    principalId: entry.state.principalId,
    version: entry.state.version,
    stateHash: entry.state.stateHash,
    ...change,
  };
}

/** Bundles whose chain every check accepts, with a local checkpoint. */
async function checkpointCases(): Promise<[string, Record<string, unknown>][]> {
  const { admin, signed } = await policyWorld();
  const entries = await signed(WITH_ENVELOPE, WITH_ENVELOPE, WITH_ENVELOPE);
  const [first, second, third] = entries;
  if (!first || !second || !third) throw new Error("missing entry");
  const against = (localCheckpoint: unknown) => ({
    bundle: bundleOf(entries),
    signerPublicKeys: [admin],
    localCheckpoint,
  });
  return [
    ["a checkpoint at the state", against(checkpointOf(third))],
    ["a checkpoint at an earlier state", against(checkpointOf(first))],
    ["a checkpoint that is null", against(null)],
    ["a checkpoint that is undefined", against(undefined)],
    [
      "a checkpoint of another principal",
      against(checkpointOf(third, { principalId: "group-2" })),
    ],
    [
      "a checkpoint of another principal type",
      against(checkpointOf(third, { principalType: "organization" })),
    ],
    [
      "a checkpoint ahead of the state",
      against(checkpointOf(third, { version: 4 })),
    ],
    [
      "a checkpoint at the state with another hash",
      against(checkpointOf(third, { stateHash: "ab".repeat(32) })),
    ],
    [
      "a checkpoint at an earlier state with another hash",
      against(checkpointOf(second, { stateHash: "ab".repeat(32) })),
    ],
    [
      "a checkpoint at an earlier version with a later state's hash",
      against(checkpointOf(third, { version: 2 })),
    ],
    [
      "a checkpoint at version zero",
      against(checkpointOf(first, { version: 0 })),
    ],
    [
      "a checkpoint between two versions",
      against(checkpointOf(first, { version: 1.5 })),
    ],
    [
      "a checkpoint of another principal ahead of the state",
      against(checkpointOf(third, { principalId: "group-2", version: 4 })),
    ],
  ];
}

/** Bundles whose current artifacts are checked after its signatures. */
async function artifactCases(): Promise<[string, Record<string, unknown>][]> {
  const { admin, second, signed } = await policyWorld();
  const entries = await signed(WITH_ENVELOPE);
  const [entry] = entries;
  if (!entry) throw new Error("missing entry");
  const bundle = bundleOf(entries);
  const of = (change: Partial<PrincipalPolicyBundle>, extra = {}) => ({
    bundle: { ...bundle, ...change },
    signerPublicKeys: [admin],
    ...extra,
  });
  const envelopes = (change: Record<string, unknown>) =>
    of({
      currentMemberEnvelopes: {
        ...bundle.currentMemberEnvelopes,
        ...change,
      },
    });
  const twoEntries = await signed(
    {
      projection: [ADMIN, ADMIN_B],
      envelopes: [envelopeOf("user-b", 2), ADMIN_ENVELOPE],
    },
    {
      projection: [ADMIN, ADMIN_B],
      envelopes: [envelopeOf("user-b", 2), ADMIN_ENVELOPE],
      signerUserId: "user-b",
      signerUserKeyFingerprint: second.signingKeyFingerprint,
      payloadCiphertext: "é\u{1f600} payload",
    },
  );
  const head = authorityHead(3);
  const strangers = await signed({ envelopes: [envelopeOf("user-x")] });
  const none = await signed({});
  const reference = { ...entry.state, stateHash: "ab".repeat(32) };
  const shortKem = { ...ADMIN_ENVELOPE, kemCipherText: "AAAA" };
  return [
    ["a first state", of({})],
    [
      "two admins' states",
      { bundle: bundleOf(twoEntries), signerPublicKeys: [admin, second] },
    ],
    [
      "an external admin's group with no members",
      {
        bundle: bundleOf(
          await signed({ projection: [], externalAuthority: head }),
        ),
        signerPublicKeys: [admin],
        externalAuthority: authorityOf([head], ["user-admin"]),
      },
    ],
    [
      "a payload the state does not commit to",
      of({ currentPayload: { ciphertext: "other" } }),
    ],
    ["an empty payload", of({ currentPayload: { ciphertext: "" } })],
    ["envelopes of another principal", envelopes({ principalId: "group-2" })],
    [
      "envelopes of another principal type",
      envelopes({ principalType: "organization" }),
    ],
    ["envelopes of another state", envelopes({ stateHash: "ab".repeat(32) })],
    ["envelopes of another key epoch", envelopes({ epoch: 2 })],
    [
      "an envelope with a short ciphertext",
      envelopes({ envelopes: [shortKem] }),
    ],
    [
      "an envelope given twice",
      envelopes({ envelopes: [ADMIN_ENVELOPE, ADMIN_ENVELOPE] }),
    ],
    [
      "an envelope the state does not commit to",
      envelopes({ envelopes: [envelopeOf("user-admin", 2)] }),
    ],
    [
      "no envelope where the state commits to one",
      envelopes({ envelopes: [] }),
    ],
    [
      "envelopes for others than the projection's members",
      { bundle: bundleOf(strangers), signerPublicKeys: [admin] },
    ],
    [
      "no envelopes for the projection's member",
      { bundle: bundleOf(none), signerPublicKeys: [admin] },
    ],
    [
      "an envelope for a member the projection does not have",
      {
        bundle: bundleOf(
          await signed({ envelopes: [ADMIN_ENVELOPE, envelopeOf("user-x")] }),
        ),
        signerPublicKeys: [admin],
      },
    ],
    // Which refusal is met first.
    [
      "a reference to another state beside another payload",
      of(
        { currentPayload: { ciphertext: "other" } },
        { expectedReference: reference },
      ),
    ],
    [
      "a reference to another state beside a checkpoint ahead",
      of(
        {},
        {
          expectedReference: reference,
          localCheckpoint: checkpointOf(entry, { version: 2 }),
        },
      ),
    ],
    [
      "a checkpoint ahead beside another payload",
      of(
        { currentPayload: { ciphertext: "other" } },
        { localCheckpoint: checkpointOf(entry, { version: 2 }) },
      ),
    ],
    [
      "another payload beside envelopes of another principal",
      of({
        currentPayload: { ciphertext: "other" },
        currentMemberEnvelopes: {
          ...bundle.currentMemberEnvelopes,
          principalId: "group-2",
        },
      }),
    ],
    [
      "envelopes of another state with a short ciphertext",
      envelopes({ stateHash: "ab".repeat(32), envelopes: [shortKem] }),
    ],
    [
      "a state with no signature beside another payload",
      of({
        currentState: { ...bundle.currentState, signature: "c2ln" },
        currentPayload: { ciphertext: "other" },
      }),
    ],
    [
      "a projection the state does not commit to beside another payload",
      {
        bundle: {
          ...bundleOf([beside(entry, { projection: [ADMIN, ADMIN_B] })]),
          currentPayload: { ciphertext: "other" },
        },
        signerPublicKeys: [admin],
      },
    ],
  ];
}

async function bundleCases(): Promise<NamedArgs[]> {
  return [...(await artifactCases()), ...(await checkpointCases())].map(
    ([name, args]) => ({
      name,
      args,
      reachesSignatures: REFUSED_TOO.has(name),
    }),
  );
}

interface BundleArgs {
  readonly bundle: PrincipalPolicyBundle;
  readonly signerPublicKeys: readonly VectorSignerKey[];
  readonly externalAuthority?: never;
  readonly expectedReference?: never;
  readonly localCheckpoint?: never;
}

async function verifyWith(signaturesVerify: boolean, args: BundleArgs) {
  const { value: result, asked } = await withPolicySignaturesSaidTo(
    signaturesVerify,
    () =>
      verifyPrincipalPolicyBundle({
        bundle: args.bundle,
        externalAuthority: args.externalAuthority,
        expectedReference: args.expectedReference,
        localCheckpoint: args.localCheckpoint,
        signerPublicKeys: args.signerPublicKeys.map((key) => ({
          userId: key.userId as string,
          signingKeyFingerprint: key.signingKeyFingerprint as string,
          signingPublicKey: publicKeyOf(key),
        })),
      } as never),
  );
  if (!result.ok) {
    throw result.error;
  }
  if (!result.value.history) {
    throw new Error("a verified bundle holds its history");
  }
  return recorded({ ...result.value, history: result.value.history }, asked);
}

test("policy bundles answer as their recorded vectors say", async () => {
  await expectKeyingVectorFile(
    "principal/policy_bundle.jsonl",
    [
      "verifyPrincipalPolicyBundle, with every signature said to verify and",
      "(signatureRefused) with every one said not to. A signer's key is spelled",
      "as its length and the byte it is filled with.",
      "Recorded from packages/crypto/src/keying/principalPolicy at df0f5b51e,",
      "before the core replaced it, under Bun 1.4.3.",
    ],
    casesOf(BUNDLE, await bundleCases()),
    {
      [BUNDLE]: (args: BundleArgs) => verifyWith(true, args),
      [`${BUNDLE}.signatureRefused`]: (args: BundleArgs) =>
        verifyWith(false, args),
    },
  );
});
