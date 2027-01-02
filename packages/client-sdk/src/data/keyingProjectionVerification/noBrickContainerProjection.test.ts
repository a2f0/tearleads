import { expect, test } from "bun:test";
import type { VerifiedContainerAccessManifest } from "@tearleads/crypto";
import { fixtureHash } from "@tearleads/crypto/canonical-test-fixtures";
import { containerWrappingPublicKeyForTest } from "@tearleads/crypto/container-wrapping-test-fixtures";
import {
  createNoBrickTraceRecorder,
  type NoBrickOutcome,
  type NoBrickProjection,
  type NoBrickTraceRecorder,
  persistNoBrickTrace,
} from "@tearleads/test-utils";
import {
  type ContainerLevelMeta,
  createChildContainerFixture,
  createContainerManifestFixture,
  createContainerMaterialId,
  createContainerSuccessor,
  createDocumentAnchor,
  createNoBrickEngineDevice,
  createNoBrickSigner,
  type DocumentAnchor,
  grantUserOnContainer,
  NO_BRICK_ORG_ID,
  type NoBrickEngineDevice,
  type NoBrickSigner,
} from "../../../test/helpers/data/noBrickEngineHarness";

/**
 * Projects runs of the real Rust container-path verifier
 * (`tearleads-engine`'s `verify_container_writer_projection_with_memo` +
 * `enforce_and_advance_projection_checkpoints` inside `tearleads-engine-wasm`)
 * onto the NoBrickedDevice model's action vocabulary. Replayed through TLC by
 * `scripts/protocol/checkNoBrickProjection.ts`.
 */

const DEVICE = "d1";
const ROOT_ID = "ancestor-root";
const CHILD_ID = "ancestor-child";

interface Scenario {
  readonly alice: NoBrickSigner;
  readonly mallory: NoBrickSigner;
  readonly peers: readonly NoBrickSigner[];
  readonly root1: VerifiedContainerAccessManifest;
  readonly root2: VerifiedContainerAccessManifest;
  readonly child1: VerifiedContainerAccessManifest;
  readonly anchor: DocumentAnchor;
}

interface World {
  readonly scenario: Scenario;
  readonly recorder: NoBrickTraceRecorder;
  readonly authority: VerifiedContainerAccessManifest[];
  readonly dependent: VerifiedContainerAccessManifest[];
  readonly forged: VerifiedContainerAccessManifest[];
  nextPeer: number;
}

async function createScenario(): Promise<Scenario> {
  const alice = await createNoBrickSigner("alice");
  const mallory = await createNoBrickSigner("mallory");
  const peers = await Promise.all([
    createNoBrickSigner("peer-1"),
    createNoBrickSigner("peer-2"),
    createNoBrickSigner("peer-3"),
    createNoBrickSigner("peer-4"),
    createNoBrickSigner("peer-5"),
  ]);
  const rootKey1 = await createContainerMaterialId(ROOT_ID, 1);
  const rootKey2 = await createContainerMaterialId(ROOT_ID, 2);
  const childKey1 = await createContainerMaterialId(CHILD_ID, 1);

  const root1 = await createContainerManifestFixture({
    containerId: ROOT_ID,
    containerKeyEpochId: rootKey1,
    directGrants: [
      { accessLevel: "admin", subjectId: alice.userId, subjectType: "user" },
      { accessLevel: "admin", subjectId: mallory.userId, subjectType: "user" },
    ],
    organizationId: NO_BRICK_ORG_ID,
    referencedUserDeviceHeads: [
      alice.referencedUserDeviceHead,
      mallory.referencedUserDeviceHead,
    ],
    signer: alice.keyPair,
    signerUserId: alice.userId,
  });
  const root2 = await createContainerSuccessor({
    body: {
      containerKeyEpochId: rootKey2,
      containerKeyPublicKey: containerWrappingPublicKeyForTest(rootKey2),
      eventType: "container.revoke",
      keyringHash: await fixtureHash("root2-keyring"),
      parentManifestHash: null,
      predecessorBridgeHash: await fixtureHash("root2-bridge"),
      referencedUserDeviceHeads: [alice.referencedUserDeviceHead],
      subjectId: mallory.userId,
      subjectType: "user",
    },
    cited: [root1.manifestHash],
    previous: root1,
    signer: alice,
    state: () => ({
      containerKeyEpochId: rootKey2,
      directGrants: [
        { accessLevel: "admin", subjectId: alice.userId, subjectType: "user" },
      ],
      referencedUserDeviceHeads: [alice.referencedUserDeviceHead],
    }),
  });
  const child1 = await createChildContainerFixture({
    childId: CHILD_ID,
    keyEpochId: childKey1,
    organizationId: NO_BRICK_ORG_ID,
    parent: root1,
    signer: alice,
  });
  const anchor = await createDocumentAnchor({
    openingPath: [root1, child1],
    organizationId: NO_BRICK_ORG_ID,
    signer: alice,
  });
  return { alice, anchor, child1, mallory, peers, root1, root2 };
}

function createWorld(
  scenario: Scenario,
  recorder: NoBrickTraceRecorder,
): World {
  return {
    authority: [scenario.root1],
    dependent: [scenario.child1],
    forged: [],
    nextPeer: 0,
    recorder,
    scenario,
  };
}

function freshPeer(world: World): NoBrickSigner {
  const peer = world.scenario.peers[world.nextPeer];
  if (!peer) throw new Error("ran out of test peers");
  world.nextPeer += 1;
  return peer;
}

function served(world: World): VerifiedContainerAccessManifest[] {
  return [...world.authority, ...world.dependent, ...world.forged];
}

function byHash(
  manifests: readonly VerifiedContainerAccessManifest[],
  hash: string | null,
): VerifiedContainerAccessManifest | undefined {
  return manifests.find((m) => m.manifestHash === hash);
}

function honestPrefixOf(
  world: World,
  head: VerifiedContainerAccessManifest,
): number {
  let current = head;
  while (!byHash(world.dependent, current.manifestHash)) {
    const previous = byHash(served(world), current.state.previousManifestHash);
    if (!previous) throw new Error("forged head must extend predecessor");
    current = previous;
  }
  return current.state.epoch;
}

function projectionOf(
  world: World,
  root: VerifiedContainerAccessManifest,
  head: VerifiedContainerAccessManifest,
): NoBrickProjection {
  const cited = head.event.event.dependencyManifestHashes
    .map((hash) => byHash(world.authority, hash)?.state.epoch)
    .find((epoch) => epoch !== undefined);
  if (cited === undefined) {
    throw new Error("served head must cite an honest authority head");
  }
  return {
    authority: root.state.epoch,
    cited,
    head: head.state.epoch,
    honestPrefix: honestPrefixOf(world, head),
    late: head.event.event.signerUserId === world.scenario.mallory.userId,
  };
}

function containerLevels(
  world: World,
  root: VerifiedContainerAccessManifest,
  child: VerifiedContainerAccessManifest,
): readonly ContainerLevelMeta[] {
  const all = served(world);
  const rootKeyEpoch =
    root.manifestHash === world.scenario.root2.manifestHash ? 2 : 1;
  const rootHistory = all.filter(
    (entry) =>
      entry.state.containerId === ROOT_ID &&
      entry.manifestHash !== root.manifestHash,
  );
  const childHistory = all.filter(
    (entry) =>
      entry.state.containerId === CHILD_ID &&
      entry.manifestHash !== child.manifestHash,
  );
  return [
    {
      createdBy: root,
      head: root,
      history: rootHistory,
      keyEpoch: rootKeyEpoch,
      parentKeyEpochId: null,
    },
    {
      createdBy: world.scenario.child1,
      head: child,
      history: childHistory,
      keyEpoch: 1,
      parentKeyEpochId: world.scenario.root1.state.containerKeyEpochId,
    },
  ];
}

async function verifyServed(
  world: World,
  device: NoBrickEngineDevice,
  root: VerifiedContainerAccessManifest,
  child: VerifiedContainerAccessManifest,
): Promise<{
  readonly outcome: NoBrickOutcome;
  readonly incidentCode: string | null;
}> {
  const res = await device.verifyServedPath({
    allBundles: served(world),
    levels: containerLevels(world, root, child),
  });
  return res;
}

async function createDevice(
  world: World,
  initialCheckpoint: 0 | 1,
): Promise<NoBrickEngineDevice> {
  const device = createNoBrickEngineDevice({
    anchor: world.scenario.anchor,
    author: world.scenario.alice,
    signers: [
      world.scenario.alice,
      world.scenario.mallory,
      ...world.scenario.peers,
    ],
  });
  if (initialCheckpoint === 1) {
    const res = await verifyServed(
      world,
      device,
      world.scenario.root1,
      world.scenario.child1,
    );
    expect(res).toMatchObject({ incidentCode: null, outcome: "accepted" });
  }
  return device;
}

async function commit(
  world: World,
  signer: NoBrickSigner,
): Promise<VerifiedContainerAccessManifest> {
  const root = world.authority.at(-1);
  const previous = world.dependent.at(-1);
  if (!root || !previous) throw new Error("chains are never empty");
  const head = await grantUserOnContainer({
    cited: [root.manifestHash, previous.manifestHash],
    previous,
    signer,
    subject: freshPeer(world),
  });
  world.dependent.push(head);
  world.recorder.record({
    action: "CommitDependent",
    late: signer.userId === world.scenario.mallory.userId,
  });
  return head;
}

function revoke(world: World): void {
  world.authority.push(world.scenario.root2);
  world.recorder.record({ action: "RevokeLateSigner" });
}

async function forge(
  world: World,
  input: {
    readonly cited: readonly VerifiedContainerAccessManifest[];
    readonly previous: VerifiedContainerAccessManifest;
    readonly signer: NoBrickSigner;
  },
): Promise<VerifiedContainerAccessManifest> {
  const head = await grantUserOnContainer({
    cited: input.cited.map((entry) => entry.manifestHash),
    previous: input.previous,
    signer: input.signer,
    subject: freshPeer(world),
  });
  world.forged.push(head);
  return head;
}

async function honestSync(
  world: World,
  device: NoBrickEngineDevice,
): Promise<NoBrickOutcome> {
  const root = world.authority.at(-1);
  const head = world.dependent.at(-1);
  if (!root || !head) throw new Error("chains are never empty");
  const res = await verifyServed(world, device, root, head);
  world.recorder.record({
    action: "HonestSync",
    device: DEVICE,
    observed: { outcome: res.outcome },
  });
  return res.outcome;
}

async function dishonestSync(
  world: World,
  device: NoBrickEngineDevice,
  root: VerifiedContainerAccessManifest,
  head: VerifiedContainerAccessManifest,
): Promise<{
  readonly outcome: NoBrickOutcome;
  readonly incidentCode: string | null;
}> {
  const projection = projectionOf(world, root, head);
  const res = await verifyServed(world, device, root, head);
  world.recorder.record({
    action: "Verify",
    device: DEVICE,
    observed: { outcome: res.outcome },
    projection,
  });
  return res;
}

test("a late-delivered head is accepted, and rollback, a revoked signer, a fork, and the residual project onto the model", async () => {
  const scenario = await createScenario();
  const recorder = createNoBrickTraceRecorder("container-late-delivery", {
    [DEVICE]: 1,
  });
  const world = createWorld(scenario, recorder);
  const device = await createDevice(world, 1);
  try {
    const child2 = await commit(world, scenario.mallory);
    revoke(world);
    expect(await honestSync(world, device)).toBe("accepted");

    // Root rollback below local checkpoint.
    expect(
      await dishonestSync(world, device, scenario.root1, child2),
    ).toMatchObject({ incidentCode: "rollback", outcome: "refused" });

    // Mallory forging after revocation, citing the head that revoked her.
    const forgedAtRoot2 = await forge(world, {
      cited: [scenario.root2, child2],
      previous: child2,
      signer: scenario.mallory,
    });
    expect(
      await dishonestSync(world, device, scenario.root2, forgedAtRoot2),
    ).toMatchObject({ incidentCode: "unauthorized", outcome: "refused" });

    // Same-epoch fork of the head this device already holds.
    const fork = await forge(world, {
      cited: [scenario.root1, scenario.child1],
      previous: scenario.child1,
      signer: scenario.mallory,
    });
    expect(
      await dishonestSync(world, device, scenario.root2, fork),
    ).toMatchObject({ incidentCode: "equivocation", outcome: "refused" });

    // Documented residual: forgery citing root1 extending child2.
    const residual = await forge(world, {
      cited: [scenario.root1, child2],
      previous: child2,
      signer: scenario.mallory,
    });
    expect(
      await dishonestSync(world, device, scenario.root2, residual),
    ).toMatchObject({ outcome: "accepted" });

    persistNoBrickTrace(recorder.trace());
  } finally {
    device.close();
  }
});

test("a chain whose middle entry cites an older root is accepted, and a regression and a stale served root are refused", async () => {
  const scenario = await createScenario();
  const recorder = createNoBrickTraceRecorder("container-late-chain", {
    [DEVICE]: 1,
  });
  const world = createWorld(scenario, recorder);
  const device = await createDevice(world, 1);
  try {
    await commit(world, scenario.mallory);
    revoke(world);
    const child3 = await commit(world, scenario.alice);
    expect(await honestSync(world, device)).toBe("accepted");

    // Head citing an older root than child3 already established.
    const regressed = await forge(world, {
      cited: [scenario.root1, child3],
      previous: child3,
      signer: scenario.mallory,
    });
    expect(
      await dishonestSync(world, device, scenario.root2, regressed),
    ).toMatchObject({ incidentCode: "rollback", outcome: "refused" });

    // Served root older than the one child3's signature proves exists.
    expect(
      await dishonestSync(world, device, scenario.root1, child3),
    ).toMatchObject({ incidentCode: "rollback", outcome: "refused" });

    persistNoBrickTrace(recorder.trace());
  } finally {
    device.close();
  }
});

test("a device with no history refuses a stale served root and accepts the current projection", async () => {
  const scenario = await createScenario();
  const recorder = createNoBrickTraceRecorder("container-fresh-device", {
    [DEVICE]: 0,
  });
  const world = createWorld(scenario, recorder);
  const device = await createDevice(world, 0);
  try {
    revoke(world);
    const child2 = await commit(world, scenario.alice);
    // No checkpoint to roll back against: refused purely by served-ancestor descent.
    expect(
      await dishonestSync(world, device, scenario.root1, child2),
    ).toMatchObject({ incidentCode: "rollback", outcome: "refused" });
    expect(await honestSync(world, device)).toBe("accepted");

    persistNoBrickTrace(recorder.trace());
  } finally {
    device.close();
  }
});
