import { MAX_USER_DEVICES } from "@tearleads/validators/util";
import { fieldProbeCases } from "../core/keyingVectorProbes.testFixtures";
import type { KeyingVectorCase } from "../core/keyingVectors.testFixtures";
import type { UserDeviceStateLink } from "./userDeviceStateTypes";
import { ADVANCE } from "./userDeviceTransitionVectorCases.testFixtures";
import type { UserDeviceVectorScene } from "./userDeviceVectorScene.testFixtures";

export const CHAIN = "verifyUserDeviceChain";
export const SIGNATURE = "assertUserDeviceStateSignature";

const OTHER_HASH = "a".repeat(64);
const OTHER_ID = "123e4567-e89b-42d3-a456-426614174000";

function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`the scene has no ${name}`);
  return value;
}

interface Advance {
  readonly identity?: unknown;
  readonly progress: unknown;
  readonly link: unknown;
}
/** The links and keys every advance case is a change to. */
function advanceParts(scene: UserDeviceVectorScene) {
  const progress = (index: number) =>
    required(scene.progress[index], "progress");
  const link = (index: number) => required(scene.bundles[index], "bundle").link;
  const genesis = link(0);
  const paired = link(1);
  const [phoneKeys] = paired.addedDeviceKeys;
  const { pairTwo } = scene.branches;
  const [firstKeys, secondKeys] = pairTwo.bundle.link.addedDeviceKeys;
  if (!phoneKeys || !firstKeys || !secondKeys) throw new Error("missing keys");
  const { stranger } = scene;
  const strangerKeys = {
    deviceId: stranger.deviceId,
    signingPublicKey: stranger.signingPublicKey,
    encapsulationPublicKey: stranger.encapsulationPublicKey,
  };
  const after = (index: number, change: object): Advance => ({
    progress: progress(index),
    link: { ...link(index + 1), ...change },
  });
  const withState = (change: object) =>
    after(0, { state: { ...paired.state, ...change } });
  const two = (first: object, second: object): Advance => ({
    progress: progress(0),
    link: {
      ...pairTwo.bundle.link,
      addedDeviceKeys: [
        { ...firstKeys, ...first },
        { ...secondKeys, ...second },
      ],
    },
  });
  const laptop = required(progress(0).devices[0], "laptop");
  return {
    progress,
    link,
    genesis,
    paired,
    phoneKeys,
    pairTwo,
    firstKeys,
    secondKeys,
    stranger,
    strangerKeys,
    after,
    withState,
    two,
    laptop,
  };
}

type Parts = ReturnType<typeof advanceParts>;
type Advances = Record<string, Advance>;

/** Whose chain a link and its progress are. */
function identityAdvances(
  scene: UserDeviceVectorScene,
  parts: Parts,
): Advances {
  const { progress, genesis, paired } = parts;
  return {
    "another root for the user": {
      identity: scene.otherIdentity,
      progress: null,
      link: genesis,
    },
    "another user": {
      identity: { ...scene.identity, userId: OTHER_ID },
      progress: null,
      link: genesis,
    },
    "another root's recovery key": {
      identity: {
        ...scene.identity,
        rootRecoveryPublicKey: scene.otherIdentity.rootRecoveryPublicKey,
      },
      progress: null,
      link: genesis,
    },
    "progress of another user": {
      progress: { ...progress(0), userId: OTHER_ID },
      link: paired,
    },
    "progress under another root": {
      progress: { ...progress(0), rootSigningKeyFingerprint: OTHER_HASH },
      link: paired,
    },
    "progress under another recovery key": {
      progress: { ...progress(0), rootRecoveryKeyFingerprint: OTHER_HASH },
      link: paired,
    },
    "a link that is no link and progress of another user": {
      progress: { ...progress(0), userId: OTHER_ID },
      link: { state: null },
    },
  };
}

/** The keys a link carries for the devices its state adds. */
function addedKeyAdvances(
  scene: UserDeviceVectorScene,
  parts: Parts,
): Advances {
  const { progress, pairTwo, phoneKeys, firstKeys, secondKeys } = parts;
  const { stranger, strangerKeys, after } = parts;
  return {
    "no added keys": after(0, { addedDeviceKeys: [] }),
    "a stranger's keys too": after(0, {
      addedDeviceKeys: [phoneKeys, strangerKeys],
    }),
    "a stranger's keys instead": after(0, { addedDeviceKeys: [strangerKeys] }),
    "keys the state adds nothing for": after(1, {
      addedDeviceKeys: [strangerKeys],
    }),
    "the keys in another order": {
      progress: progress(0),
      link: {
        ...pairTwo.bundle.link,
        addedDeviceKeys: [secondKeys, firstKeys],
      },
    },
    "another signing key": after(0, {
      addedDeviceKeys: [
        { ...phoneKeys, signingPublicKey: stranger.signingPublicKey },
      ],
    }),
    "another encapsulation key": after(0, {
      addedDeviceKeys: [
        {
          ...phoneKeys,
          encapsulationPublicKey: stranger.encapsulationPublicKey,
        },
      ],
    }),
    "a short encapsulation key": after(0, {
      addedDeviceKeys: [{ ...phoneKeys, encapsulationPublicKey: "AAAA" }],
    }),
    "an encapsulation key as the signing key": after(0, {
      addedDeviceKeys: [
        { ...phoneKeys, signingPublicKey: phoneKeys.encapsulationPublicKey },
      ],
    }),
    "a signing key with a newline": after(0, {
      addedDeviceKeys: [
        {
          ...phoneKeys,
          signingPublicKey: `${phoneKeys.signingPublicKey.slice(0, -1)}\n`,
        },
      ],
    }),
    "a signing key with spare bits": after(0, {
      addedDeviceKeys: [
        {
          ...phoneKeys,
          signingPublicKey: `${stranger.signingPublicKey.slice(0, -1)}B`,
        },
      ],
    }),
    "a committed malformed encapsulation key": after(0, {
      state: scene.signed.malformedKem,
      addedDeviceKeys: [
        {
          ...phoneKeys,
          encapsulationPublicKey: stranger.malformedEncapsulationPublicKey,
        },
      ],
    }),
    "a malformed encapsulation key the state does not commit": after(0, {
      addedDeviceKeys: [
        {
          ...phoneKeys,
          encapsulationPublicKey: stranger.malformedEncapsulationPublicKey,
        },
      ],
    }),
  };
}

/** Two keys wrong at once, and the key of the epoch a link opens. */
function settledKeyAdvances(parts: Parts): Advances {
  const { progress, genesis, stranger, after, two } = parts;
  return {
    "two keys wrong, the second sooner": two(
      { encapsulationPublicKey: stranger.encapsulationPublicKey },
      { signingPublicKey: "AAAA" },
    ),
    "two keys wrong, both after one digest": two(
      { signingPublicKey: stranger.signingPublicKey },
      { encapsulationPublicKey: "AAAA" },
    ),
    "two keys wrong, the second after one digest": two(
      { encapsulationPublicKey: stranger.encapsulationPublicKey },
      { signingPublicKey: stranger.signingPublicKey },
    ),
    "two keys wrong, both after two digests": two(
      { encapsulationPublicKey: stranger.encapsulationPublicKey },
      { encapsulationPublicKey: stranger.encapsulationPublicKey },
    ),
    "a user key the chain holds": after(0, {
      userEncryptionPublicKey: required(progress(0).keyEpochs[0], "epoch")
        .userEncryptionPublicKey,
    }),
    "a genesis without its user key": {
      progress: null,
      link: { ...genesis, userEncryptionPublicKey: null },
    },
    "a genesis with another user key": {
      progress: null,
      link: {
        ...genesis,
        userEncryptionPublicKey: stranger.encapsulationPublicKey,
      },
    },
    "a genesis with a malformed user key": {
      progress: null,
      link: {
        ...genesis,
        userEncryptionPublicKey: stranger.malformedEncapsulationPublicKey,
      },
    },
    "a rotation without its user key": after(1, {
      userEncryptionPublicKey: null,
    }),
  };
}

/** A link's signature, and a link's shape and place in its chain. */
function signatureAdvances(
  scene: UserDeviceVectorScene,
  parts: Parts,
): Advances {
  const { progress, link, genesis, paired, phoneKeys } = parts;
  const { stranger, after, withState, laptop } = parts;
  return {
    "a forged signature": withState({
      signature: required(scene.forgedSignatures[1], "signature"),
    }),
    "another link's signature": withState({
      signature: genesis.state.signature,
    }),
    "a signature and a space": withState({
      signature: `${paired.state.signature} `,
    }),
    "a signature and a newline": withState({
      signature: `${paired.state.signature}\n`,
    }),
    "a short signature": withState({ signature: "c2ln" }),
    "a signature with a lone surrogate": withState({
      signature: `\ud800${paired.state.signature.slice(1)}`,
    }),
    "a changed signed field": withState({
      keyEnvelopesHash: genesis.state.keyEnvelopesHash,
    }),
    "a stranger's signature": after(0, { state: scene.signed.byStranger }),
    "the root's signature under a device's name": after(0, {
      state: scene.signed.byRoot,
    }),
    "the device's own second signature": after(0, {
      state: scene.signed.resigned,
    }),
    "a signer whose held key is another": {
      progress: {
        ...progress(0),
        devices: [{ ...laptop, signingPublicKey: stranger.signingPublicKey }],
      },
      link: paired,
    },
    "an extra key": after(0, { extra: true }),
    "too many added keys": after(0, {
      addedDeviceKeys: Array.from(
        { length: MAX_USER_DEVICES + 1 },
        () => phoneKeys,
      ),
    }),
    "the same added keys twice": after(0, {
      addedDeviceKeys: [phoneKeys, phoneKeys],
    }),
    "the link replayed": { progress: progress(1), link: paired },
    "a link ahead of the head": { progress: progress(0), link: link(2) },
    "the fork against the paired chain": {
      progress: progress(1),
      link: scene.branches.fork.bundle.link,
    },
  };
}

function advances(scene: UserDeviceVectorScene): Advances {
  const parts = advanceParts(scene);
  const { progress } = parts;
  const cases: Advances = {
    ...identityAdvances(scene, parts),
    ...addedKeyAdvances(scene, parts),
    ...settledKeyAdvances(parts),
    ...signatureAdvances(scene, parts),
  };
  for (const [index, bundle] of scene.bundles.entries()) {
    cases[`link ${index + 1}`] = {
      progress: index === 0 ? null : progress(index - 1),
      link: bundle.link,
    };
  }
  for (const [name, { after: index, bundle }] of Object.entries(
    scene.branches,
  )) {
    cases[`the ${name} link`] = {
      progress: progress(index),
      link: bundle.link,
    };
  }
  return cases;
}

export function advanceCases(scene: UserDeviceVectorScene): KeyingVectorCase[] {
  const paired = required(scene.bundles[1], "bundle").link;
  const [phoneKeys] = paired.addedDeviceKeys;
  if (!phoneKeys) throw new Error("missing keys");
  const progress = required(scene.progress[0], "progress");
  const probes = [
    ...fieldProbeCases(ADVANCE, "link", { ...paired }),
    ...fieldProbeCases(ADVANCE, "keys", { ...phoneKeys }).map((probe) => {
      const { keys } = probe.args;
      return {
        ...probe,
        name: probe.name.replace(" with ", " with added keys' "),
        args: { link: { ...paired, addedDeviceKeys: [keys] } },
      };
    }),
  ].map((probe) => ({
    ...probe,
    args: { identity: scene.identity, progress, ...probe.args },
  }));
  return [
    ...Object.entries(advances(scene)).map(
      ([name, { identity, progress: held, link }]) => ({
        name: `${ADVANCE} of ${name}`,
        op: ADVANCE,
        args: { identity: identity ?? scene.identity, progress: held, link },
      }),
    ),
    ...probes,
  ];
}

interface Chain {
  readonly identity?: unknown;
  readonly progress?: unknown;
  readonly links: readonly unknown[];
}

export function chainCases(scene: UserDeviceVectorScene): KeyingVectorCase[] {
  const links: readonly UserDeviceStateLink[] = scene.bundles.map(
    (bundle) => bundle.link,
  );
  const progress = (index: number) =>
    required(scene.progress[index], "progress");
  const link = (index: number) => required(links[index], "link");
  const forged = (index: number): UserDeviceStateLink => ({
    ...link(index),
    state: {
      ...link(index).state,
      signature: required(scene.forgedSignatures[index], "signature"),
    },
  });
  const replaced = (changes: Record<number, unknown>): unknown[] =>
    links.map((current, index) =>
      index in changes ? changes[index] : current,
    );
  const noKeys = { ...link(1), addedDeviceKeys: [] };
  const cases: Record<string, Chain> = {
    "the whole chain": { links },
    "no links and no progress": { links: [] },
    "no links and verified progress": { progress: progress(4), links: [] },
    "no links and progress under another root": {
      identity: scene.otherIdentity,
      progress: progress(4),
      links: [],
    },
    "a link that is no link and progress under another root": {
      identity: scene.otherIdentity,
      progress: progress(1),
      links: [{ state: null }],
    },
    "the chain without genesis": { links: links.slice(1) },
    "a forged first signature": { links: replaced({ 0: forged(0) }) },
    "a forged last signature": { links: replaced({ 4: forged(4) }) },
    "a forged signature before a link that is no link": {
      links: replaced({ 1: forged(1), 3: { state: null } }),
    },
    "a forged signature before a repeated link": {
      links: replaced({ 1: forged(1), 3: link(2) }),
    },
    "a forged signature before a padded one": {
      links: replaced({
        1: forged(1),
        3: {
          ...link(3),
          state: { ...link(3).state, signature: ` ${link(3).state.signature}` },
        },
      }),
    },
    "missing keys before a forged signature": {
      links: replaced({ 1: noKeys, 3: forged(3) }),
    },
    "a link that is no link": { links: replaced({ 3: { state: null } }) },
    "a link dropped": { links: links.filter((_, index) => index !== 2) },
    "a link repeated": { links: [...links.slice(0, 3), ...links.slice(2)] },
    "two links swapped": { links: replaced({ 2: link(3), 3: link(2) }) },
    "a branch and then the chain": {
      links: [link(0), scene.branches.fork.bundle.link, link(2)],
    },
  };
  for (const index of links.keys()) {
    cases[`the chain resumed after link ${index + 1}`] = {
      progress: progress(index),
      links: links.slice(index + 1),
    };
  }
  return Object.entries(cases).map(
    ([name, { identity, progress: held, links: given }]) => ({
      name: `${CHAIN} of ${name}`,
      op: CHAIN,
      args: {
        identity: identity ?? scene.identity,
        ...(held === undefined ? {} : { progress: held }),
        links: given,
      },
    }),
  );
}

export function signatureCases(
  scene: UserDeviceVectorScene,
): KeyingVectorCase[] {
  const genesis = required(scene.bundles[0], "bundle").link.state;
  const paired = required(scene.bundles[1], "bundle").link.state;
  const laptop = required(
    required(scene.progress[0], "progress").devices[0],
    "laptop",
  );
  const cases: Record<string, { state: unknown; signerPublicKey: string }> = {
    "the root's genesis": {
      state: genesis,
      signerPublicKey: scene.identity.rootSigningPublicKey,
    },
    "a device's state": {
      state: paired,
      signerPublicKey: laptop.signingPublicKey,
    },
    "a key the state does not name": {
      state: paired,
      signerPublicKey: scene.stranger.signingPublicKey,
    },
    "a forged signature": {
      state: {
        ...paired,
        signature: required(scene.forgedSignatures[1], "signature"),
      },
      signerPublicKey: laptop.signingPublicKey,
    },
    "a padded signature": {
      state: { ...paired, signature: `${paired.signature}=` },
      signerPublicKey: laptop.signingPublicKey,
    },
    "a stranger's signature": {
      state: scene.signed.byStranger,
      signerPublicKey: laptop.signingPublicKey,
    },
  };
  return Object.entries(cases).map(([name, args]) => ({
    name: `${SIGNATURE} of ${name}`,
    op: SIGNATURE,
    args,
  }));
}
