import * as fc from "fast-check";
import { generateSigningSeedAndKeyPair } from "../../signing/generateKeyPair";
import {
  createVerifiedContainerAccessEvent,
  createVerifiedDocumentAccessEvent,
} from "../access/accessEvent.testFixtures";
import {
  createContainerKeyEpochFixture,
  createContainerKeyWrap,
} from "../containerKek/containerKek.testFixtures";
import { fixtureContainerKekMaterialId } from "../containerKek/containerKekMaterial.testFixtures";
import { containerWrappingPublicKeyForTest } from "../containerKek/containerWrapping.testFixtures";
import { fixtureHash } from "../core/canonical.testFixtures";
import { createDocumentLinkSetManifestFixture } from "../documentAccess/documentLinkSetManifest.testFixtures";
import {
  type ContainerAccessEventBody,
  type ContainerAccessManifestState,
  type ContainerDirectGrant,
  type ContainerUserRecipientKey,
  computeAccessManifestHash,
  type DocumentAccessEventBody,
  deriveContainerAccessManifest,
  type VerifiedContainerAccessManifest,
  type VerifiedContainerKekState,
  type VerifiedDocumentLinkSetManifest,
  verifyContainerAccessManifest,
  verifyContainerKekState,
  verifyDocumentLinkSetManifest,
} from "../index";

/**
 * Generators for the keying property suite (#2192 Gate F2). fast-check draws
 * small *plans*; the async builders below sign and derive the real
 * manifests, policies, and key states those plans describe, so every
 * property runs the production verifiers over signed inputs. Signing keys
 * come from a fixed pool because ML-DSA-87 key generation and signing
 * dominate the cost of a run.
 */

const ORGANIZATION_ID = "organization-property";
const ACCESS_LEVELS = ["read", "write", "admin"] as const;
type AccessLevel = (typeof ACCESS_LEVELS)[number];

interface PoolSigner {
  readonly userId: string;
  readonly signing: ReturnType<typeof generateSigningSeedAndKeyPair>;
}

export const POOL_SIZE = 4;
export const KEYING_PROPERTY_RUNS = 8;
let poolPromise: Promise<readonly PoolSigner[]> | undefined;

/** The creator is always `pool[0]`; the others are grantees or forgers. */
export function signerPool(): Promise<readonly PoolSigner[]> {
  poolPromise ??= Promise.resolve(
    Array.from({ length: POOL_SIZE }, (_, index) => ({
      userId: `user-${index}`,
      signing: generateSigningSeedAndKeyPair(),
    })),
  );
  return poolPromise;
}

type ContainerStepPlan =
  | {
      readonly kind: "grant";
      readonly user: number;
      readonly level: AccessLevel;
    }
  | { readonly kind: "revoke"; readonly user: number }
  | { readonly kind: "rekey" };

interface ContainerChainPlan {
  /** Grants at creation for pool users 1..3, by index; the creator is admin. */
  readonly initial: readonly {
    readonly user: number;
    readonly level: AccessLevel;
  }[];
  readonly steps: readonly ContainerStepPlan[];
}

export const granteeArb = fc.integer({ min: 1, max: POOL_SIZE - 1 });
const levelArb = fc.constantFrom(...ACCESS_LEVELS);

export const containerChainPlanArb: fc.Arbitrary<ContainerChainPlan> =
  fc.record({
    initial: fc.uniqueArray(fc.record({ user: granteeArb, level: levelArb }), {
      maxLength: POOL_SIZE - 1,
      selector: (grant) => grant.user,
    }),
    steps: fc.array(
      fc.oneof(
        fc.record({
          kind: fc.constant("grant" as const),
          user: granteeArb,
          level: levelArb,
        }),
        fc.record({ kind: fc.constant("revoke" as const), user: granteeArb }),
        fc.record({ kind: fc.constant("rekey" as const) }),
      ),
      { maxLength: 3 },
    ),
  });

export function sortedGrants(
  grants: readonly ContainerDirectGrant[],
): ContainerDirectGrant[] {
  return [...grants].sort((left, right) =>
    `${left.subjectType}:${left.subjectId}`.localeCompare(
      `${right.subjectType}:${right.subjectId}`,
    ),
  );
}

let keyEpochCounter = 0;
const epochsByContainer = new Map<string, number>();
/** Key epoch ids commit to key material; the fixture id has that shape. */
async function freshKeyEpochId(
  containerId: string,
  keyEpoch = (epochsByContainer.get(containerId) ?? 0) + 1,
): Promise<string> {
  epochsByContainer.set(containerId, keyEpoch);
  keyEpochCounter += 1;
  return fixtureContainerKekMaterialId(
    `${containerId}:key-epoch:${keyEpochCounter}`,
    containerId,
    keyEpoch,
  );
}

interface ContainerChain {
  readonly containerId: string;
  readonly creator: PoolSigner;
  /** Every manifest in epoch order; the last is the head. */
  readonly manifests: readonly VerifiedContainerAccessManifest[];
}

/** A successor manifest derived from a signed event and the state change it makes. */
export async function containerSuccessor(input: {
  readonly body: ContainerAccessEventBody;
  readonly previous: VerifiedContainerAccessManifest;
  readonly signer: PoolSigner;
  readonly state: Partial<ContainerAccessManifestState>;
}): Promise<VerifiedContainerAccessManifest> {
  const event = await createVerifiedContainerAccessEvent({
    body: input.body,
    objectId: input.previous.state.containerId,
    organizationId: ORGANIZATION_ID,
    previousManifestHash: input.previous.manifestHash,
    signer: input.signer.signing,
    signerUserId: input.signer.userId,
  });
  const state: ContainerAccessManifestState = {
    ...input.previous.state,
    ...input.state,
    epoch: input.previous.state.epoch + 1,
    eventHash: event.eventHash,
    previousManifestHash: input.previous.manifestHash,
  };
  const manifest = await deriveContainerAccessManifest(state);
  // The production verifier is the honest twin of every generated step, and
  // its output carries the checkpoint evidence later properties rely on.
  const verified = await verifyContainerAccessManifest({
    manifest,
    expectedManifestHash: await computeAccessManifestHash(manifest),
    event,
    previousManifest: input.previous,
    previousContainerPath: [input.previous],
  });
  if (!verified.ok) throw verified.error;
  return verified.value;
}

async function rotationBody(containerId: string): Promise<{
  readonly containerKeyEpochId: string;
  readonly containerKeyPublicKey: string;
  readonly keyringHash: string;
  readonly predecessorBridgeHash: string;
}> {
  const containerKeyEpochId = await freshKeyEpochId(containerId);
  return {
    containerKeyEpochId,
    containerKeyPublicKey:
      containerWrappingPublicKeyForTest(containerKeyEpochId),
    keyringHash: await fixtureHash(
      `${containerId}:keyring:${containerKeyEpochId}`,
    ),
    predecessorBridgeHash: await fixtureHash(
      `${containerId}:bridge:${containerKeyEpochId}`,
    ),
  };
}

/** One planned step applied to the chain head; null when the plan step is a no-op. */
async function applyContainerStep(
  previous: VerifiedContainerAccessManifest,
  step: ContainerStepPlan,
  creator: PoolSigner,
  subjectId: string,
): Promise<VerifiedContainerAccessManifest | null> {
  const granted = previous.state.directGrants.some(
    (grant) => grant.subjectId === subjectId,
  );
  if (step.kind === "grant") {
    if (granted) return null;
    const { createReferencedUserDeviceHead } = await import(
      "../containerKek/containerUserRecipientKey.testFixtures"
    );
    const grant: ContainerDirectGrant = {
      subjectType: "user",
      subjectId,
      accessLevel: step.level,
    };
    const userHead = await createReferencedUserDeviceHead(subjectId);
    return containerSuccessor({
      body: {
        containerKeyPublicKey: previous.state.containerKeyPublicKey,
        eventType: "container.grant",
        containerKeyEpochId: previous.state.containerKeyEpochId,
        grant,
        referencedPrincipalHead: null,
        referencedUserDeviceHead: userHead,
      },
      previous,
      signer: creator,
      state: {
        directGrants: sortedGrants([...previous.state.directGrants, grant]),
        referencedUserDeviceHeads: [
          ...previous.state.referencedUserDeviceHeads.filter(
            (head) => head.userId !== subjectId,
          ),
          userHead,
        ],
      },
    });
  }
  if (step.kind === "revoke") {
    if (!granted) return null;
    const rotation = await rotationBody(previous.state.containerId);
    const remainingHeads = previous.state.referencedUserDeviceHeads.filter(
      (head) => head.userId !== subjectId,
    );
    return containerSuccessor({
      body: {
        eventType: "container.revoke",
        parentManifestHash: null,
        ...rotation,
        referencedUserDeviceHeads: remainingHeads,
        subjectId,
        subjectType: "user",
      },
      previous,
      signer: creator,
      state: {
        containerKeyEpochId: rotation.containerKeyEpochId,
        containerKeyPublicKey: rotation.containerKeyPublicKey,
        directGrants: previous.state.directGrants.filter(
          (grant) => grant.subjectId !== subjectId,
        ),
        referencedUserDeviceHeads: remainingHeads,
      },
    });
  }
  const rotation = await rotationBody(previous.state.containerId);
  return containerSuccessor({
    body: {
      eventType: "container.rekey",
      parentManifestHash: null,
      ...rotation,
      referencedPrincipalHeads: previous.state.referencedPrincipalHeads,
      referencedUserDeviceHeads: previous.state.referencedUserDeviceHeads,
    },
    previous,
    signer: creator,
    state: {
      containerKeyEpochId: rotation.containerKeyEpochId,
      containerKeyPublicKey: rotation.containerKeyPublicKey,
    },
  });
}

/** Materialize a plan: a signed create by the creator, then each step signed by the creator. */
export async function buildContainerChain(
  plan: ContainerChainPlan,
  label: string,
): Promise<ContainerChain> {
  const pool = await signerPool();
  const creator = pool[0];
  if (!creator) throw new Error("signer pool is never empty");
  const containerId = `container-${label}`;
  const { createContainerManifestFixture } = await import(
    "../containerAccess/containerAccess.testFixtures"
  );
  const initialGrants = sortedGrants([
    { subjectType: "user", subjectId: creator.userId, accessLevel: "admin" },
    ...plan.initial.map((grant) => ({
      subjectType: "user" as const,
      subjectId: pool[grant.user]?.userId ?? "",
      accessLevel: grant.level,
    })),
  ]);
  const created = await createContainerManifestFixture({
    containerId,
    containerKeyEpochId: await freshKeyEpochId(containerId, 1),
    directGrants: initialGrants,
    organizationId: ORGANIZATION_ID,
    signer: creator.signing,
    signerUserId: creator.userId,
  });
  const first = await verifyContainerAccessManifest({
    manifest: created.manifest,
    expectedManifestHash: created.manifestHash,
    event: created.event,
  });
  if (!first.ok) throw first.error;
  const manifests: VerifiedContainerAccessManifest[] = [first.value];
  for (const step of plan.steps) {
    const previous = manifests.at(-1);
    if (!previous) throw new Error("chain is never empty");
    const subjectId =
      step.kind === "rekey" ? "" : (pool[step.user]?.userId ?? "");
    const next = await applyContainerStep(previous, step, creator, subjectId);
    if (next) manifests.push(next);
  }
  return { containerId, creator, manifests };
}

/**
 * A document linked to every given container head through successive
 * signed link events, each verified by the production link-set verifier
 * against the previous verified manifest, so the honest input is one the
 * verifier itself accepted.
 */
export async function buildLinkedDocument(input: {
  readonly creator: PoolSigner;
  readonly documentId: string;
  readonly heads: readonly VerifiedContainerAccessManifest[];
}): Promise<VerifiedDocumentLinkSetManifest> {
  let previous: VerifiedDocumentLinkSetManifest | null = null;
  const linked: string[] = [];
  for (const [index, head] of input.heads.entries()) {
    const body: DocumentAccessEventBody = {
      blobRewraps: [],
      eventType: "document.link",
      containerId: head.state.containerId,
      containerManifestHash: head.manifestHash,
    };
    const event = await createVerifiedDocumentAccessEvent({
      body,
      dependencyManifestHashes: input.heads
        .slice(0, index + 1)
        .map((manifest) => manifest.manifestHash),
      objectId: input.documentId,
      organizationId: ORGANIZATION_ID,
      previousManifestHash: previous?.manifestHash ?? null,
      signer: input.creator.signing,
      signerUserId: input.creator.userId,
    });
    linked.push(head.state.containerId);
    const candidate = await createDocumentLinkSetManifestFixture({
      documentId: input.documentId,
      event,
      linkedContainerIds: [...linked],
      organizationId: ORGANIZATION_ID,
      previousManifestHash: previous?.manifestHash ?? null,
      epoch: index + 1,
    });
    const verified = await verifyDocumentLinkSetManifest({
      manifest: candidate.manifest,
      expectedManifestHash: candidate.manifestHash,
      event,
      targetContainerPath: [head],
      ...(previous
        ? {
            previousManifest: previous,
            authorizingContainerPaths: input.heads
              .slice(0, index)
              .map((manifest) => [manifest]),
          }
        : {}),
    });
    if (!verified.ok) throw verified.error;
    previous = verified.value;
  }
  if (!previous) throw new Error("a linked document needs a container");
  return previous;
}

export function checkpointOf(manifest: VerifiedContainerAccessManifest) {
  return {
    objectKind: "container" as const,
    objectId: manifest.state.containerId,
    organizationId: manifest.state.organizationId,
    epoch: manifest.state.epoch,
    manifestHash: manifest.manifestHash,
  };
}

/**
 * A KEK state wrapping the epoch key to exactly the manifest's directly
 * granted users, which is the recipient set the verifier derives.
 */
export async function buildKekState(
  manifests: readonly VerifiedContainerAccessManifest[],
): Promise<{
  readonly keyEpoch: Awaited<ReturnType<typeof createContainerKeyEpochFixture>>;
  readonly recipients: readonly ContainerUserRecipientKey[];
  readonly wraps: Awaited<ReturnType<typeof createContainerKeyWrap>>[];
  readonly state: VerifiedContainerKekState;
}> {
  const manifest = manifests.at(-1);
  if (!manifest) throw new Error("a KEK state needs a container manifest");
  const createdByManifest = manifests.find(
    (entry) =>
      entry.state.containerKeyEpochId === manifest.state.containerKeyEpochId,
  );
  if (!createdByManifest)
    throw new Error("a KEK state needs its creation manifest");
  const keyEpoch = await createContainerKeyEpochFixture({
    manifest,
    createdByManifest,
    keyEpoch: new Set(manifests.map((entry) => entry.state.containerKeyEpochId))
      .size,
  });
  const recipientUserIds = manifest.state.directGrants
    .filter((grant) => grant.subjectType === "user")
    .map((grant) => grant.subjectId);
  const { containerUserRecipientKeyFromHead } = await import("../index");
  const { createContainerUserRecipientKey } = await import(
    "../containerKek/containerUserRecipientKey.testFixtures"
  );
  const recipients: ContainerUserRecipientKey[] = await Promise.all(
    recipientUserIds.map(async (userId) => {
      const head = manifest.state.referencedUserDeviceHeads.find(
        (entry) => entry.userId === userId,
      );
      return head
        ? containerUserRecipientKeyFromHead(head)
        : createContainerUserRecipientKey(userId);
    }),
  );
  const wraps = await Promise.all(
    recipients.map((recipient) =>
      createContainerKeyWrap({
        containerKeyEpochId: keyEpoch.id,
        recipientKind: "user",
        recipientId: recipient.userId,
        recipientKeyEpochId: recipient.recipientKeyEpochId,
        recipientKeyFingerprint: recipient.recipientKeyFingerprint,
        wrapManifestHash: manifest.manifestHash,
      }),
    ),
  );
  const result = await verifyContainerKekState({
    containerManifest: manifest,
    containerManifestHistory: manifests.slice(0, -1),
    keyEpoch,
    userRecipientKeys: recipients,
    wraps,
  });
  if (!result.ok) throw result.error;
  return { keyEpoch, recipients, wraps, state: result.value };
}
