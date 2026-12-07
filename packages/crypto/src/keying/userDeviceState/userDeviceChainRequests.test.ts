import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { watchCoreVerification } from "../../signing/signatureBatch.testFixtures";
import { verifyHistorySignature } from "../../signing/verifiedHistorySignature";
import { MAX_SIGNATURE_BATCH_ITEMS } from "../../signing/verifyBatch";
import { MAX_KEYING_ARTIFACT_JSON_LENGTH } from "../core/artifactJson";
import { userDeviceStateClient } from "../core/userDeviceStateClient";
import {
  advanceUserDeviceChain,
  verifyUserDeviceChain,
} from "./userDeviceChain";
import { normalizeSignedUserDeviceState } from "./userDeviceState";
import {
  createUserDevices,
  flipLastBase64Byte,
  UserDeviceChainFixture,
} from "./userDeviceState.testFixtures";
import type {
  UserDeviceChainProgress,
  UserDeviceStateLink,
} from "./userDeviceStateTypes";

/*
 * A chain is read by `@tearleads/core` in requests: no more links than
 * signatures may be held together, and no more text than one request carries.
 * These tests hold the seams between requests to what one request decides.
 */

beforeEach(() => {
  verifyHistorySignature.clear();
});

afterEach(() => {
  mock.restore();
});

function outcome(
  result: Awaited<ReturnType<typeof verifyUserDeviceChain>>,
): unknown {
  return result.ok
    ? { ok: true, value: result.value }
    : { ok: false, code: result.error.code, message: result.error.message };
}

function forged(link: UserDeviceStateLink): UserDeviceStateLink {
  return {
    ...link,
    state: {
      ...link.state,
      signature: flipLastBase64Byte(link.state.signature),
    },
  };
}

function linkAt(
  links: readonly UserDeviceStateLink[],
  position: number,
): UserDeviceStateLink {
  const link = links[position];
  if (!link) throw new Error("missing link");
  return link;
}

function replaced(
  links: readonly UserDeviceStateLink[],
  changes: Record<number, unknown>,
): UserDeviceStateLink[] {
  return links.map((link, index) =>
    index in changes ? (changes[index] as UserDeviceStateLink) : link,
  );
}

/** A chain of `length` links: genesis, then one device rotating. */
async function longChain(length: number) {
  const [laptop] = createUserDevices(1);
  if (!laptop) throw new Error("missing device");
  const chain = await UserDeviceChainFixture.start(laptop);
  for (let link = 1; link < length; link += 1) {
    await chain.apply({ rotate: true, signer: laptop });
  }
  return chain;
}

/** How many requests the chain verifier makes, and of how many links each. */
function watchChainRequests(): { links: () => number[] } {
  const spy = spyOn(userDeviceStateClient, "verifyUserDeviceChain");
  return {
    links: () => spy.mock.calls.map(([request]) => request?.links?.length ?? 0),
  };
}

test("a chain past one batch is read in requests of one batch, each settled before the next", async () => {
  const chain = await longChain(MAX_SIGNATURE_BATCH_ITEMS + 4);
  const { identity, links } = chain;
  const requests = watchChainRequests();
  expect(outcome(await verifyUserDeviceChain({ identity, links }))).toEqual({
    ok: true,
    value: chain.verified,
  });
  expect(requests.links()).toEqual([MAX_SIGNATURE_BATCH_ITEMS, 4]);

  // A refusal in the second request is decided against the chain the first
  // one left: a forged signature there beats a later link that is no link.
  const last = links.length - 1;
  for (const [name, changes, code] of [
    [
      "a forged signature",
      { [last - 2]: forged(linkAt(links, last - 2)) },
      "signature_mismatch",
    ],
    ["a link that is no link", { [last]: { state: null } }, "invalid_shape"],
    [
      "a forged signature before a link that is no link",
      {
        [last - 2]: forged(linkAt(links, last - 2)),
        [last]: { state: null },
      },
      "signature_mismatch",
    ],
  ] as const) {
    verifyHistorySignature.clear();
    const result = await verifyUserDeviceChain({
      identity,
      links: replaced(links, changes),
    });
    expect({ name, ...(outcome(result) as object) }).toMatchObject({
      name,
      ok: false,
      code,
    });
  }
});

test("links that together exceed one request cross in several, their signatures still checked together", async () => {
  // Three states that each replace 32 devices carry 32 devices' keys apiece.
  const devices = createUserDevices(96);
  const chain = await UserDeviceChainFixture.start(...devices.slice(0, 32));
  await chain.apply({
    remove: devices.slice(0, 32),
    add: devices.slice(32, 64),
  });
  await chain.apply({ remove: devices.slice(32, 64), add: devices.slice(64) });
  const { identity, links } = chain;
  const lengths = links.map((link) => JSON.stringify(link).length);
  expect(lengths.reduce((sum, length) => sum + length, 0)).toBeGreaterThan(
    MAX_KEYING_ARTIFACT_JSON_LENGTH,
  );

  verifyHistorySignature.clear();
  const requests = watchChainRequests();
  const core = watchCoreVerification();
  expect(outcome(await verifyUserDeviceChain({ identity, links }))).toEqual({
    ok: true,
    value: chain.verified,
  });
  expect(requests.links()).toEqual([2, 1]);
  expect(core.counts()).toEqual({ single: 0, batch: 1, batched: [3] });

  // A forged first signature is still what a later refusal loses to, though
  // the two were read by different requests.
  verifyHistorySignature.clear();
  const result = await verifyUserDeviceChain({
    identity,
    links: replaced(links, {
      0: forged(linkAt(links, 0)),
      2: { ...links[2], addedDeviceKeys: [] },
    }),
  });
  expect(outcome(result)).toMatchObject({ code: "signature_mismatch" });
});

test("what links carry in notes counts toward one request as their text does", async () => {
  const chain = await longChain(1);
  const { identity } = chain;
  // A property name with a lone surrogate is left out of a link's text and
  // spelled only in its note: eight links of almost no text, and a fifth of
  // what a request carries apiece.
  const name = `\ud800${"a".repeat(MAX_KEYING_ARTIFACT_JSON_LENGTH / 5)}`;
  const links = Array.from({ length: 8 }, () => ({ [name]: 1 }));
  const requests = watchChainRequests();
  const result = await verifyUserDeviceChain({
    identity,
    progress: chain.verified,
    links: links as unknown as UserDeviceStateLink[],
  });
  expect(outcome(result)).toMatchObject({ ok: false, code: "invalid_shape" });
  // The first link is refused, so only the first request is made: of the
  // four links that fit, and not of all eight.
  expect(requests.links()).toEqual([4]);
});

test("a pinned identity that is not text is a fault, and never an identity", async () => {
  const chain = await longChain(1);
  const result = await verifyUserDeviceChain({
    identity: { ...chain.identity, userId: "\ud800" },
    progress: { ...chain.verified, userId: "\ufffd" },
    links: [],
  });
  expect(outcome(result)).toEqual({
    ok: false,
    code: "invalid_shape",
    message: "the pinned root identity holds a value that is not text",
  });
});

test("a link too large to cross is refused in its turn", async () => {
  const chain = await longChain(3);
  const { identity, links } = chain;
  const oversized: UserDeviceStateLink = {
    ...linkAt(links, 1),
    userEncryptionPublicKey: "A".repeat(MAX_KEYING_ARTIFACT_JSON_LENGTH),
  };
  const refusal = {
    ok: false,
    code: "invalid_shape",
    message: "user device state link is larger than a keying request carries",
  };
  expect(
    outcome(
      await verifyUserDeviceChain({
        identity,
        links: replaced(links, { 1: oversized }),
      }),
    ),
  ).toEqual(refusal);
  expect(
    outcome(
      await advanceUserDeviceChain({
        identity,
        progress: null,
        link: { ...oversized, state: linkAt(links, 0).state },
      }),
    ),
  ).toEqual(refusal);

  // The signature read before it is checked first, and a link before it that
  // is no link is refused first.
  verifyHistorySignature.clear();
  expect(
    outcome(
      await verifyUserDeviceChain({
        identity,
        links: replaced(links, {
          0: forged(linkAt(links, 0)),
          1: oversized,
        }),
      }),
    ),
  ).toMatchObject({ code: "signature_mismatch" });
  expect(
    outcome(
      await verifyUserDeviceChain({
        identity,
        links: replaced(links, { 0: { state: null }, 1: oversized }),
      }),
    ),
  ).toMatchObject({
    message: "user device state link has unexpected keys: state",
  });

  // Saved progress is held to the pinned identity before any link is read,
  // one too large included.
  const other = (await longChain(1)).identity;
  const progress = await verifyUserDeviceChain({
    identity,
    links: [linkAt(links, 0)],
  });
  if (!progress.ok) throw progress.error;
  expect(
    outcome(
      await verifyUserDeviceChain({
        identity: other,
        progress: progress.value,
        links: [oversized],
      }),
    ),
  ).toMatchObject({ code: "object_mismatch" });
});

test("a restored chain that is not what its type says is a fault, and never a chain", async () => {
  const [laptop, phone] = createUserDevices(2);
  if (!laptop || !phone) throw new Error("missing device");
  const chain = await UserDeviceChainFixture.start(laptop);
  const genesis = chain.verified;
  await chain.apply({ add: [phone], signer: laptop });
  const [, paired] = chain.links;
  if (!paired) throw new Error("missing link");
  const advance = (progress: UserDeviceChainProgress) =>
    advanceUserDeviceChain({
      identity: chain.identity,
      progress,
      link: paired,
    });
  const [device] = genesis.devices;
  if (!device) throw new Error("missing device");

  expect((await advance(genesis)).ok).toBe(true);
  for (const corrupt of [
    { ...genesis, userId: "\ud800" },
    {
      ...genesis,
      head: { ...genesis.head, version: "1" as unknown as number },
    },
    { ...genesis, stateHashes: [7 as unknown as string] },
    {
      ...genesis,
      devices: [{ ...device, addedAt: null as unknown as string }],
    },
  ]) {
    expect(outcome(await advance(corrupt))).toMatchObject({
      ok: false,
      code: "invalid_shape",
      message: expect.stringContaining("a verified user device chain holds"),
    });
  }

  // The signing device's key is read as the verifier read it: one that does
  // not decode is the refusal of the state that device signs.
  const undecodable = await advance({
    ...genesis,
    devices: [{ ...device, signingPublicKey: "not base64!" }],
  });
  expect(outcome(undecodable)).toMatchObject({
    ok: false,
    code: "invalid_shape",
  });
  // One that decodes to another key is not the key its state names.
  const other = phone.signingKeyPair.signingPublicKey;
  expect(
    outcome(
      await advance({
        ...genesis,
        devices: [
          { ...device, signingPublicKey: btoa(String.fromCharCode(...other)) },
        ],
      }),
    ),
  ).toMatchObject({ code: "signer_mismatch" });
});

test("a signed state keeps a signature the core cannot answer with", async () => {
  const chain = await longChain(1);
  const [genesis] = chain.links;
  if (!genesis) throw new Error("missing link");
  const state = { ...genesis.state, signature: "a\ud800\u{1f600}" };
  expect(normalizeSignedUserDeviceState(state)).toEqual(state);
  expect(
    outcome(
      await verifyUserDeviceChain({
        identity: chain.identity,
        links: [{ ...genesis, state }],
      }),
    ),
  ).toMatchObject({ code: "signature_mismatch" });

  // It is the signature that crossed: the state is read once.
  let reads = 0;
  const changing = Object.defineProperty({ ...genesis.state }, "signature", {
    enumerable: true,
    get: () => {
      reads += 1;
      return reads === 1 ? "\ud800" : "";
    },
  });
  expect(normalizeSignedUserDeviceState(changing).signature).toBe("\ud800");
  expect(reads).toBe(1);
});
