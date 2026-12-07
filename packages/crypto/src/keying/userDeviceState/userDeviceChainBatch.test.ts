import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { watchCoreVerification } from "../../signing/signatureBatch.testFixtures";
import { verifyHistorySignature } from "../../signing/verifiedHistorySignature";
import { MAX_SIGNATURE_BATCH_ITEMS } from "../../signing/verifyBatch";
import type { KeyingVerificationResult } from "../core/verificationError";
import {
  advanceUserDeviceChain,
  verifyUserDeviceChain,
} from "./userDeviceChain";
import {
  createUserDevices,
  flipLastBase64Byte,
  UserDeviceChainFixture,
} from "./userDeviceState.testFixtures";
import type {
  UserDeviceChainProgress,
  UserDeviceStateLink,
  UserRootIdentity,
} from "./userDeviceStateTypes";

// Signature mathematics is remembered process-wide; each test starts cold so
// its crossings into the core are its own.
beforeEach(() => {
  verifyHistorySignature.clear();
});

afterEach(() => {
  mock.restore();
});

type Links = readonly UserDeviceStateLink[];

/** Root genesis, a pairing, a rotation, a root pairing, then a revocation. */
async function fiveLinkChain() {
  const [laptop, phone, tablet] = createUserDevices(3);
  if (!laptop || !phone || !tablet) throw new Error("missing device");
  const chain = await UserDeviceChainFixture.start(laptop);
  await chain.apply({ add: [phone], signer: laptop });
  await chain.apply({ rotate: true, signer: phone });
  await chain.apply({ add: [tablet] });
  await chain.apply({ remove: [phone], signer: laptop });
  return chain;
}

/** The chain verified as it was before batching: one link, one signature. */
async function oneLinkAtATime(
  identity: UserRootIdentity,
  links: Links,
): Promise<KeyingVerificationResult<UserDeviceChainProgress>> {
  let progress: UserDeviceChainProgress | null = null;
  let result = await verifyUserDeviceChain({ identity, links: [] });
  for (const link of links) {
    result = await advanceUserDeviceChain({ identity, progress, link });
    if (!result.ok) return result;
    progress = result.value;
  }
  return result;
}

function outcome(result: KeyingVerificationResult<UserDeviceChainProgress>) {
  return result.ok
    ? { ok: true, value: result.value }
    : { ok: false, code: result.error.code, message: result.error.message };
}

function replaced(links: Links, position: number, link: UserDeviceStateLink) {
  return links.map((current, index) => (index === position ? link : current));
}

function linkAt(links: Links, position: number): UserDeviceStateLink {
  const link = links[position];
  if (!link) throw new Error("missing link");
  return link;
}

function forgedSignature(link: UserDeviceStateLink): UserDeviceStateLink {
  return {
    ...link,
    state: {
      ...link.state,
      signature: flipLastBase64Byte(link.state.signature),
    },
  };
}

/** Every single-link mutation: signature, message, key, order, truncation. */
function singleLinkMutations(links: Links): { name: string; links: Links }[] {
  const mutations: { name: string; links: Links }[] = [];
  for (const [position, link] of links.entries()) {
    const other = linkAt(links, (position + 1) % links.length);
    const { state } = link;
    const candidates: Record<string, Links> = {
      "forged signature": replaced(links, position, forgedSignature(link)),
      "another link's signature": replaced(links, position, {
        ...link,
        state: { ...state, signature: other.state.signature },
      }),
      "padded signature": replaced(links, position, {
        ...link,
        state: { ...state, signature: `${state.signature}\n` },
      }),
      "changed signed field": replaced(links, position, {
        ...link,
        state: { ...state, keyEnvelopesHash: other.state.keyEnvelopesHash },
      }),
      "changed signer key fingerprint": replaced(links, position, {
        ...link,
        state: {
          ...state,
          signerKeyFingerprint: state.rootRecoveryKeyFingerprint,
        },
      }),
      "another link's added keys": replaced(links, position, {
        ...link,
        addedDeviceKeys: other.addedDeviceKeys,
      }),
      "swapped with the next link": links.map((current, index) =>
        index === position
          ? other
          : index === (position + 1) % links.length
            ? link
            : current,
      ),
      "link dropped": links.filter((_, index) => index !== position),
      "link repeated": [
        ...links.slice(0, position + 1),
        ...links.slice(position),
      ],
    };
    for (const [name, mutated] of Object.entries(candidates)) {
      mutations.push({ name: `${name} at link ${position}`, links: mutated });
    }
  }
  return mutations;
}

test("a chain verified in one batch is decided as it is one link at a time, for every single-link mutation", async () => {
  const chain = await fiveLinkChain();
  const { identity, links } = chain;
  expect(outcome(await verifyUserDeviceChain({ identity, links }))).toEqual({
    ok: true,
    value: chain.verified,
  });
  const refusals = new Set<string>();
  for (const mutation of singleLinkMutations(links)) {
    // Each side starts cold, so neither is answered by what the other proved.
    verifyHistorySignature.clear();
    const expected = outcome(await oneLinkAtATime(identity, mutation.links));
    verifyHistorySignature.clear();
    const batched = outcome(
      await verifyUserDeviceChain({ identity, links: mutation.links }),
    );
    expect({ name: mutation.name, ...batched }).toEqual({
      name: mutation.name,
      ...expected,
    });
    // Warm, the remembered prefix must not change the answer either.
    expect(
      outcome(await verifyUserDeviceChain({ identity, links: mutation.links })),
    ).toEqual(expected);
    if ("code" in expected) refusals.add(expected.code);
  }
  // The mutations reach refusals on both sides of the signature check.
  expect(refusals.has("signature_mismatch")).toBe(true);
  expect(refusals.size).toBeGreaterThan(2);
});

test("an earlier refused signature is reported before a later link's structural refusal", async () => {
  const chain = await fiveLinkChain();
  const { identity, links } = chain;
  const laterBreaks: Record<string, Links> = {
    "a repeated link": replaced(links, 3, linkAt(links, 2)),
    "a link that is not a link": replaced(
      links,
      3,
      JSON.parse('{"state":null}'),
    ),
    "a link with the wrong added keys": replaced(links, 3, {
      ...linkAt(links, 3),
      addedDeviceKeys: [],
    }),
    "a padded signature": replaced(links, 3, {
      ...linkAt(links, 3),
      state: {
        ...linkAt(links, 3).state,
        signature: ` ${linkAt(links, 3).state.signature}`,
      },
    }),
  };
  for (const [name, broken] of Object.entries(laterBreaks)) {
    verifyHistorySignature.clear();
    const structural = outcome(
      await verifyUserDeviceChain({ identity, links: broken }),
    );
    expect({ name, ok: structural.ok }).toEqual({ name, ok: false });
    const forgedEarlier = replaced(
      broken,
      1,
      forgedSignature(linkAt(broken, 1)),
    );
    verifyHistorySignature.clear();
    const expected = outcome(await oneLinkAtATime(identity, forgedEarlier));
    expect(expected).toMatchObject({ code: "signature_mismatch" });
    verifyHistorySignature.clear();
    const core = watchCoreVerification();
    expect({
      name,
      ...outcome(
        await verifyUserDeviceChain({ identity, links: forgedEarlier }),
      ),
    }).toEqual({ name, ...expected });
    // The refusal came from verifying the three links held before the break,
    // and left remembered only the genesis signature ahead of the forged one.
    expect({ name, ...core.counts() }).toEqual({
      name,
      single: 0,
      batch: 1,
      batched: [3],
    });
    expect(
      (await verifyUserDeviceChain({ identity, links: links.slice(0, 3) })).ok,
    ).toBe(true);
    expect({ name, batched: core.counts().batched }).toEqual({
      name,
      batched: [3, 2],
    });
    mock.restore();
  }
});

test("an earlier structural refusal is reported before a later refused signature", async () => {
  const chain = await fiveLinkChain();
  const { identity, links } = chain;
  const broken = replaced(
    replaced(links, 1, { ...linkAt(links, 1), addedDeviceKeys: [] }),
    3,
    forgedSignature(linkAt(links, 3)),
  );
  const expected = outcome(await oneLinkAtATime(identity, broken));
  expect(expected).toMatchObject({ code: "missing_dependency" });
  verifyHistorySignature.clear();
  const core = watchCoreVerification();
  expect(
    outcome(await verifyUserDeviceChain({ identity, links: broken })),
  ).toEqual(expected);
  // Only the genesis signature, read before the refusal, was ever verified.
  expect(core.counts()).toEqual({ single: 0, batch: 1, batched: [1] });
});

test("a refused last signature yields no progress", async () => {
  const chain = await fiveLinkChain();
  const { identity, links } = chain;
  const forgedLast = replaced(links, 4, forgedSignature(linkAt(links, 4)));
  const result = await verifyUserDeviceChain({ identity, links: forgedLast });
  expect(outcome(result)).toMatchObject({
    ok: false,
    code: "signature_mismatch",
  });
});

test("a chain's signatures cross into the core together, and remembered ones not at all", async () => {
  const chain = await fiveLinkChain();
  const { identity, links } = chain;
  verifyHistorySignature.clear();
  const core = watchCoreVerification();
  expect((await verifyUserDeviceChain({ identity, links })).ok).toBe(true);
  expect(core.counts()).toEqual({ single: 0, batch: 1, batched: [5] });
  expect((await verifyUserDeviceChain({ identity, links })).ok).toBe(true);
  expect(core.counts().batch).toBe(1);

  // A refusal at link 2 leaves the two links before it remembered and
  // nothing after it: the valid chain then crosses for exactly the last three.
  verifyHistorySignature.clear();
  const forged = replaced(links, 2, forgedSignature(linkAt(links, 2)));
  expect((await verifyUserDeviceChain({ identity, links: forged })).ok).toBe(
    false,
  );
  expect((await verifyUserDeviceChain({ identity, links })).ok).toBe(true);
  expect(core.counts()).toEqual({ single: 0, batch: 3, batched: [5, 5, 3] });

  // Extending verified progress crosses only for the links that are new.
  const progress = await verifyUserDeviceChain({
    identity,
    links: links.slice(0, 3),
  });
  if (!progress.ok) throw progress.error;
  verifyHistorySignature.clear();
  expect(
    outcome(
      await verifyUserDeviceChain({
        identity,
        links: links.slice(3),
        progress: progress.value,
      }),
    ),
  ).toEqual({ ok: true, value: chain.verified });
  expect(core.counts().batched).toEqual([5, 5, 3, 2]);
});

test("a refused signature stops a long chain within one batch", async () => {
  const [laptop] = createUserDevices(1);
  if (!laptop) throw new Error("missing device");
  const chain = await UserDeviceChainFixture.start(laptop);
  for (let link = 1; link < MAX_SIGNATURE_BATCH_ITEMS + 4; link += 1) {
    await chain.apply({ rotate: true, signer: laptop });
  }
  const { identity, links } = chain;
  verifyHistorySignature.clear();
  const core = watchCoreVerification();
  expect(outcome(await verifyUserDeviceChain({ identity, links }))).toEqual({
    ok: true,
    value: chain.verified,
  });
  expect(core.counts()).toEqual({
    single: 0,
    batch: 2,
    batched: [MAX_SIGNATURE_BATCH_ITEMS, 4],
  });

  verifyHistorySignature.clear();
  const forged = replaced(links, 0, forgedSignature(linkAt(links, 0)));
  let linksRead = 0;
  const counted = new Proxy(forged, {
    get(target, property, receiver) {
      if (typeof property === "string" && /^\d+$/.test(property)) {
        linksRead += 1;
      }
      return Reflect.get(target, property, receiver);
    },
  });
  expect(
    outcome(await verifyUserDeviceChain({ identity, links: counted })),
  ).toMatchObject({ ok: false, code: "signature_mismatch" });
  // The links past the first batch were never read, let alone verified.
  expect(linksRead).toBe(MAX_SIGNATURE_BATCH_ITEMS);
  expect(core.counts().batched).toEqual([
    MAX_SIGNATURE_BATCH_ITEMS,
    4,
    MAX_SIGNATURE_BATCH_ITEMS,
  ]);
});
