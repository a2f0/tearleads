import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { base64ToBytes, bytesToBase64 } from "@tearleads/encoding";
import {
  generateUserDeviceKeys,
  type UserDeviceKeys,
} from "../../identity/userDeviceKeys";
import { toFingerprint } from "../../primitives/fingerprint";
import {
  createUserRoot,
  flipLastBase64Byte,
  signUserDeviceState,
  UserDeviceChainFixture,
} from "./userDeviceState.testFixtures";
import type {
  SignedUserDeviceState,
  UserDeviceChainProgress,
  UserDeviceStateBundle,
  UserRootIdentity,
} from "./userDeviceStateTypes";

/*
 * The signed chain the user device vectors are cases of.
 *
 * A vector of a chain verifier needs real keys and signatures, and those are
 * long: a signature is 6 KiB of base64 and a device's keys as much again. So
 * the chain is recorded once, in `device/scene.jsonl` beside the vectors, with
 * each long string named as a blob (`@blob:<n>`) and each array and object as
 * a part (`@part:<path>`), and a vector spells them by name. An operation
 * spells its arguments out before it runs and names what its answer holds
 * after, and the core's replay spells a vector file's text out the same way
 * before it reads it.
 *
 * The scene is written when it does not exist and `KEYING_VECTORS=record`,
 * and never again: its keys are random, so vectors recorded from another
 * scene would not be these.
 */

const SCENE_FILE = resolve(
  import.meta.dir,
  "../../../../core/crates/tearleads-core/src/keying/vectors/device/scene.jsonl",
);
const BLOB_PREFIX = "@blob:";
const PART_PREFIX = "@part:";
const BLOB_MIN_LENGTH = 60;

/** A root identity as a vector spells it: its keys in base64. */
export interface SceneIdentity {
  readonly userId: string;
  readonly rootSigningPublicKey: string;
  readonly rootRecoveryPublicKey: string;
}

/** A state authored against a verified chain but not appended to it. */
export interface SceneBranch {
  /** The link index whose progress the branch extends; -1 for genesis. */
  readonly after: number;
  readonly bundle: UserDeviceStateBundle;
}

/** A device's public keys, and a KEM key encapsulation refuses. */
export interface SceneStranger {
  readonly deviceId: string;
  readonly signingPublicKey: string;
  readonly encapsulationPublicKey: string;
  readonly malformedEncapsulationPublicKey: string;
}

export interface UserDeviceVectorScene {
  readonly identity: SceneIdentity;
  /** Another root for the same user id. */
  readonly otherIdentity: SceneIdentity;
  /**
   * Root genesis with the laptop, the laptop pairs the phone, the phone
   * rotates, the root pairs the tablet, the laptop revokes the phone.
   */
  readonly bundles: readonly UserDeviceStateBundle[];
  /** The verified chain after each bundle. */
  readonly progress: readonly UserDeviceChainProgress[];
  readonly branches: {
    /** The laptop pairs two devices at once, after genesis. */
    readonly pairTwo: SceneBranch;
    /** The phone signs its own removal, after it was paired. */
    readonly selfRemoval: SceneBranch;
    /** The root removes every device, after the phone was paired. */
    readonly emptied: SceneBranch;
    /** A second version 2: the laptop pairs the tablet instead. */
    readonly fork: SceneBranch;
  };
  /** A device the chain never held. */
  readonly stranger: SceneStranger;
  /** Each bundle's signature with its last byte changed. */
  readonly forgedSignatures: readonly string[];
  /** The last bundle's wrapped keys, each with its last byte changed. */
  readonly forgedWrappedKeys: readonly string[];
  /** The paired state, signed by hand as a misbehaving device would. */
  readonly signed: {
    readonly byStranger: SignedUserDeviceState;
    readonly byRoot: SignedUserDeviceState;
    readonly resigned: SignedUserDeviceState;
    /** Commits the phone to the stranger's malformed KEM key. */
    readonly malformedKem: SignedUserDeviceState;
  };
}

function sceneIdentity(identity: UserRootIdentity): SceneIdentity {
  return {
    userId: identity.userId,
    rootSigningPublicKey: bytesToBase64(identity.rootSigningPublicKey),
    rootRecoveryPublicKey: bytesToBase64(identity.rootRecoveryPublicKey),
  };
}

/** The identity a verifier takes, from the one a vector spells. */
export function rootIdentity(identity: SceneIdentity): UserRootIdentity {
  return {
    userId: identity.userId,
    rootSigningPublicKey: base64ToBytes(identity.rootSigningPublicKey),
    rootRecoveryPublicKey: base64ToBytes(identity.rootRecoveryPublicKey),
  };
}

function required<T>(value: T | null | undefined, name: string): T {
  if (value === null || value === undefined) {
    throw new Error(`the user device scene has no ${name}`);
  }
  return value;
}

async function branch(
  chain: UserDeviceChainFixture,
  after: number,
  progress: UserDeviceChainProgress | null,
  change: Parameters<UserDeviceChainFixture["author"]>[0],
  secrets?: readonly Uint8Array[],
): Promise<SceneBranch> {
  const held = chain.progress;
  chain.progress = progress;
  try {
    const authored = await chain.author(change, secrets);
    return { after, bundle: authored.bundle };
  } finally {
    chain.progress = held;
  }
}

interface AuthoredChain {
  readonly chain: UserDeviceChainFixture;
  /** The verified chain after each bundle. */
  readonly progress: UserDeviceChainProgress[];
  /** The key epoch secrets held after each bundle. */
  readonly secrets: Uint8Array[][];
}

async function authorChain(
  laptop: UserDeviceKeys,
  phone: UserDeviceKeys,
  tablet: UserDeviceKeys,
): Promise<AuthoredChain> {
  const chain = await UserDeviceChainFixture.start(laptop);
  const progress = [chain.verified];
  const secrets = [[...chain.secrets]];
  const changes: Parameters<UserDeviceChainFixture["apply"]>[0][] = [
    { add: [phone], signer: laptop },
    { rotate: true, signer: phone },
    { add: [tablet] },
    { remove: [phone], signer: laptop },
  ];
  for (const change of changes) {
    await chain.apply(change);
    progress.push(chain.verified);
    secrets.push([...chain.secrets]);
  }
  return { chain, progress, secrets };
}

async function authorBranches(
  { chain, progress, secrets }: AuthoredChain,
  laptop: UserDeviceKeys,
  phone: UserDeviceKeys,
  tablet: UserDeviceKeys,
): Promise<UserDeviceVectorScene["branches"]> {
  const genesis = required(progress[0], "progress");
  const paired = required(progress[1], "progress");
  const rotatedSecrets = [
    ...required(secrets[1], "secrets"),
    crypto.getRandomValues(new Uint8Array(32)),
  ];
  return {
    pairTwo: await branch(
      chain,
      0,
      genesis,
      { add: [phone, tablet], signer: laptop },
      secrets[0],
    ),
    selfRemoval: await branch(
      chain,
      1,
      paired,
      { remove: [phone], signer: phone },
      rotatedSecrets,
    ),
    emptied: await branch(
      chain,
      1,
      paired,
      { remove: [laptop, phone] },
      rotatedSecrets,
    ),
    fork: await branch(
      chain,
      0,
      genesis,
      { add: [tablet], signer: laptop },
      secrets[0],
    ),
  };
}

async function generateScene(): Promise<UserDeviceVectorScene> {
  const laptop = generateUserDeviceKeys();
  const phone = generateUserDeviceKeys();
  const tablet = generateUserDeviceKeys();
  const stranger = generateUserDeviceKeys();
  const authored = await authorChain(laptop, phone, tablet);
  const { chain, progress } = authored;
  const bundleAt = (index: number) => required(chain.bundles[index], "bundle");

  const malformedKem = stranger.encapsulationKeyPair.publicKey.slice();
  malformedKem.fill(0xff, 0, 2);
  const malformedFingerprint = await toFingerprint(malformedKem);
  const { signature: _signature, ...pairedUnsigned } = bundleAt(1).link.state;
  const sign = (keys: UserDeviceKeys, state = pairedUnsigned) =>
    signUserDeviceState(state, keys.signingKeyPair.signingPrivateKey);

  return {
    identity: sceneIdentity(chain.identity),
    otherIdentity: sceneIdentity(
      createUserRoot(chain.identity.userId).identity,
    ),
    bundles: chain.bundles,
    progress,
    branches: await authorBranches(authored, laptop, phone, tablet),
    stranger: {
      deviceId: stranger.deviceId,
      signingPublicKey: bytesToBase64(stranger.signingKeyPair.signingPublicKey),
      encapsulationPublicKey: bytesToBase64(
        stranger.encapsulationKeyPair.publicKey,
      ),
      malformedEncapsulationPublicKey: bytesToBase64(malformedKem),
    },
    forgedSignatures: chain.bundles.map((bundle) =>
      flipLastBase64Byte(bundle.link.state.signature),
    ),
    forgedWrappedKeys: bundleAt(4).keyEnvelopes.map((envelope) =>
      flipLastBase64Byte(envelope.wrappedKey),
    ),
    signed: {
      byStranger: await sign(stranger),
      byRoot: await signUserDeviceState(
        pairedUnsigned,
        chain.root.rootSigningKeyPair.signingPrivateKey,
      ),
      resigned: await sign(laptop),
      malformedKem: await sign(laptop, {
        ...pairedUnsigned,
        devices: pairedUnsigned.devices.map((device) =>
          device.deviceId === phone.deviceId
            ? { ...device, encapsulationKeyFingerprint: malformedFingerprint }
            : device,
        ),
      }),
    },
  };
}

/** What the scene file names: each long string, and each array and object. */
interface Names {
  /** A blob or part by the name a vector spells it with. */
  readonly named: Map<string, unknown>;
  readonly blobNames: Map<string, string>;
  readonly partNames: WeakMap<object, string>;
}

function isPart(value: unknown): value is object {
  return (
    typeof value === "object" &&
    value !== null &&
    (Array.isArray(value) || Object.getPrototypeOf(value) === Object.prototype)
  );
}

/** `value` with `change` applied to each string and each named part. */
function mapParts(
  value: unknown,
  change: (leaf: string | object) => unknown,
): unknown {
  if (typeof value === "string") return change(value);
  if (!isPart(value)) return value;
  const changed = change(value);
  if (changed !== value) return changed;
  if (Array.isArray(value)) {
    return value.map((item) => mapParts(item, change));
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, mapParts(item, change)]),
  );
}

function writeScene(scene: UserDeviceVectorScene): void {
  const blobNames = new Map<string, string>();
  const partNames = new WeakMap<object, string>();
  const lines: string[] = [];
  const spell = (value: unknown, path: string): unknown => {
    if (typeof value === "string") {
      if (value.length < BLOB_MIN_LENGTH) return value;
      let name = blobNames.get(value);
      if (name === undefined) {
        name = `${BLOB_PREFIX}b${blobNames.size}`;
        blobNames.set(value, name);
        lines.push(JSON.stringify({ name, text: value }));
      }
      return name;
    }
    if (!isPart(value)) return value;
    const known = partNames.get(value);
    if (known !== undefined) return known;
    const part = Array.isArray(value)
      ? value.map((item, index) => spell(item, `${path}.${index}`))
      : Object.fromEntries(
          Object.entries(value).map(([key, item]) => [
            key,
            spell(item, `${path}.${key}`),
          ]),
        );
    const name = `${PART_PREFIX}${path}`;
    partNames.set(value, name);
    lines.push(JSON.stringify({ name, part }));
    return name;
  };
  spell(scene, "scene");
  const header = [
    "# The signed user device chain the vectors beside this file are cases of.",
    '# One name a line: a long string ("@blob:<n>") or an array or object of',
    '# the scene ("@part:<path>"), which spells what it holds by name. A vector',
    "# spells them the same way, and its replay spells them out. Written once by",
    "# packages/crypto/src/keying/userDeviceState/userDeviceVectorScene.testFixtures.ts",
    "# from authorUserDeviceState at 30a318fc7, under Bun 1.4.3; do not edit.",
  ];
  mkdirSync(dirname(SCENE_FILE), { recursive: true });
  writeFileSync(SCENE_FILE, `${[...header, ...lines].join("\n")}\n`);
}

function readScene(): Names & { readonly scene: UserDeviceVectorScene } {
  const named = new Map<string, unknown>();
  const blobNames = new Map<string, string>();
  const partNames = new WeakMap<object, string>();
  const spellOut = (value: unknown): unknown =>
    mapParts(value, (leaf) =>
      typeof leaf === "string" && named.has(leaf) ? named.get(leaf) : leaf,
    );
  for (const line of readFileSync(SCENE_FILE, "utf8").split("\n")) {
    if (line === "" || line.startsWith("#")) continue;
    const entry: { name: string; text?: string; part?: object } =
      JSON.parse(line);
    if (entry.text !== undefined) {
      named.set(entry.name, entry.text);
      blobNames.set(entry.text, entry.name);
    } else if (entry.part !== undefined) {
      // A part is written after the parts it holds, which are built already.
      const part = spellOut(entry.part);
      if (isPart(part)) partNames.set(part, entry.name);
      named.set(entry.name, part);
    }
  }
  const scene = named.get(`${PART_PREFIX}scene`) as
    | UserDeviceVectorScene
    | undefined;
  return {
    scene: required(scene, "scene"),
    named,
    blobNames,
    partNames,
  };
}

let loaded: ReturnType<typeof readScene> | null = null;

/** The recorded scene, written first if this run records and none exists. */
export async function loadUserDeviceVectorScene(): Promise<UserDeviceVectorScene> {
  if (!loaded) {
    if (!existsSync(SCENE_FILE)) {
      const { KEYING_VECTORS } = process.env;
      if (KEYING_VECTORS !== "record") {
        throw new Error(`${SCENE_FILE} is missing`);
      }
      writeScene(await generateScene());
    }
    loaded = readScene();
  }
  return loaded.scene;
}

/**
 * `value` with each blob and each part of the scene it holds spelled by name,
 * as a vector records it. A part is one by identity: a copy of one is spelled
 * out, with the parts it still holds named.
 */
function shrinkBlobs<T>(value: T): T {
  const { blobNames, partNames } = required(loaded, "loaded scene");
  return mapParts(value, (leaf) =>
    typeof leaf === "string"
      ? (blobNames.get(leaf) ?? leaf)
      : (partNames.get(leaf) ?? leaf),
  ) as T;
}

/** `value` with each name spelled out, as an operation takes it. */
function expandBlobs<T>(value: T): T {
  const { named } = required(loaded, "loaded scene");
  return mapParts(value, (leaf) =>
    typeof leaf === "string" && named.has(leaf) ? named.get(leaf) : leaf,
  ) as T;
}

/**
 * An operation of a vector file whose arguments and answer may hold blobs:
 * `run` gets the arguments spelled out, and its answer is recorded with each
 * blob it holds spelled by name.
 */
export function sceneOperation<A, R>(
  run: (args: A) => R | Promise<R>,
): (args: A) => Promise<R> {
  return async (args) => shrinkBlobs(await run(expandBlobs(args)));
}

/** A scene operation on the one argument `key`. */
export function sceneOperationOn<Key extends string, V, R>(
  key: Key,
  run: (value: V) => R | Promise<R>,
): (args: Record<Key, V>) => Promise<R> {
  return sceneOperation((args) => run(args[key]));
}

/** `cases` with each blob their arguments hold spelled by name. */
export function sceneCases<
  C extends { readonly args: Record<string, unknown> },
>(cases: readonly C[]): C[] {
  return cases.map((vector) => ({ ...vector, args: shrinkBlobs(vector.args) }));
}

/** `count` devices a chain held and removed, the same in every replay. */
function retiredDevices(count: number): UserDeviceChainProgress["devices"] {
  return Array.from({ length: count }, (_, index) => {
    const hex = index.toString(16);
    return {
      deviceId: `00000000-0000-4000-8000-${hex.padStart(12, "0")}`,
      signingPublicKey: "",
      signingKeyFingerprint: `a${hex.padStart(63, "0")}`,
      encapsulationPublicKey: "",
      encapsulationKeyFingerprint: `b${hex.padStart(63, "0")}`,
      addedAt: "2026-01-01T00:00:00.000Z",
      addedVersion: 1,
      removedVersion: 1,
    };
  });
}

/** `progress` with `retired` removed devices ahead of its own. */
export function withRetiredDevices(
  progress: UserDeviceChainProgress | null,
  retired: number | undefined,
): UserDeviceChainProgress | null {
  if (!progress || !retired) return progress;
  return {
    ...progress,
    devices: [...retiredDevices(retired), ...progress.devices],
  };
}
