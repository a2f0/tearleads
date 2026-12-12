import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import { containers, organizations, users } from "@tearleads/api-shared/schema";
import {
  type ContainerAccessManifestState,
  type ContainerKeyEpoch,
  type ContainerKeyWrap,
  type ContainerUserRecipientKey,
  computeAccessManifestHash,
  deriveContainerAccessManifest,
  parseUserRecipientKeyEpochId,
  type VerifiedAccessEvent,
  type VerifiedContainerKekState,
  type VerifiedPrincipalPolicy,
  verifyContainerKekState,
} from "@tearleads/crypto";
import type { TestUser } from "@tearleads/test-utils";
import type { AccessManifestBundleWire } from "@tearleads/validators/request";
import type {
  ContainerMutationResponse,
  ContainerReciteResponse,
} from "@tearleads/validators/response";
import { and, eq, isNull } from "drizzle-orm";
import invariant from "invariant";
import { getAccessManifestBundle } from "../../src/access/read/accessManifestStore";
import {
  getCurrentContainerKeyEpoch,
  listContainerKeyWraps,
} from "../../src/access/read/containerKekStore";
import {
  asVerifiedContainerManifest,
  createSignedAccessEvent,
  type StoredRootFixture,
} from "./keyingWriterProjectionCore";
import { createDocument } from "./keyingWriterProjectionDocument";
import { loadVerifiedPrincipalPolicy } from "./principalPolicy";
import { registeredUser } from "./registerUser";
import {
  type StoredContainerMutation,
  storedContainerManifestBundle,
  withStoredContainerMutation,
} from "./storedContainerMutation";

export { buildRootGrantRequest } from "./containerGrantMutation";
export {
  asVerifiedContainerManifest,
  createSignedAccessEvent,
  type StoredRootFixture,
};

interface RootContainerFixture {
  readonly adminGroupId: string;
  readonly id: string;
  readonly organizationId: string;
}

async function getRootContainerForUser(
  userId: string,
): Promise<RootContainerFixture> {
  const [user] = await db
    .select({ defaultOrganizationId: users.defaultOrganizationId })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  invariant(user, "expected user row");

  const [rootContainer] = await db
    .select({ id: containers.id, organizationId: containers.organizationId })
    .from(containers)
    .where(
      and(
        eq(containers.organizationId, user.defaultOrganizationId),
        isNull(containers.parentId),
        isNull(containers.systemSlot),
      ),
    )
    .limit(1);

  invariant(rootContainer, "expected root container row");
  const [organization] = await db
    .select({ adminGroupId: organizations.adminGroupId })
    .from(organizations)
    .where(eq(organizations.id, rootContainer.organizationId))
    .limit(1);
  invariant(organization, "expected registered organization");

  return { ...rootContainer, adminGroupId: organization.adminGroupId };
}

export async function verifyKekState(input: {
  readonly bundle: AccessManifestBundleWire;
  readonly keyEpoch: ContainerKeyEpoch;
  readonly principalPolicies?: readonly VerifiedPrincipalPolicy[];
  readonly userRecipientKeys?: readonly ContainerUserRecipientKey[];
  readonly wraps: readonly ContainerKeyWrap[];
}): Promise<VerifiedContainerKekState> {
  const verified = await verifyContainerKekState({
    containerManifest: asVerifiedContainerManifest(input.bundle),
    keyEpoch: input.keyEpoch,
    principalPolicies: input.principalPolicies ?? [],
    userRecipientKeys: input.userRecipientKeys ?? [],
    wraps: input.wraps,
  });

  expect(verified.ok).toBe(true);
  if (!verified.ok) {
    throw verified.error;
  }

  return verified.value;
}

function toContainerKeyEpoch(
  keyEpoch: Awaited<ReturnType<typeof getCurrentContainerKeyEpoch>>,
): ContainerKeyEpoch {
  invariant(keyEpoch, "expected container key epoch");

  return {
    id: keyEpoch.id,
    containerId: keyEpoch.containerId,
    keyEpoch: keyEpoch.keyEpoch,
    accessManifestHash: keyEpoch.accessManifestHash,
    parentContainerKeyEpochId: keyEpoch.parentContainerKeyEpochId,
    createdByEventHash: keyEpoch.createdByEventHash,
    createdByManifestHash: keyEpoch.createdByManifestHash,
  };
}

function toContainerKeyWrap(
  wrap: Awaited<ReturnType<typeof listContainerKeyWraps>>[number],
): ContainerKeyWrap {
  return {
    containerKeyEpochId: wrap.containerKeyEpochId,
    recipientKind: wrap.recipientKind,
    recipientId: wrap.recipientId,
    recipientKeyEpochId: wrap.recipientKeyEpochId,
    recipientKeyFingerprint: wrap.recipientKeyFingerprint,
    kemCipherText: wrap.kemCipherText,
    wrappedKey: wrap.wrappedKey,
    wrapManifestHash: wrap.wrapManifestHash,
  };
}

function principalPolicyKey(policy: VerifiedPrincipalPolicy): string {
  return [
    policy.principalType,
    policy.principalId,
    policy.version,
    policy.stateHash,
  ].join(":");
}

export function uniquePrincipalPolicies(
  policies: readonly VerifiedPrincipalPolicy[],
): VerifiedPrincipalPolicy[] {
  const policiesByKey = new Map<string, VerifiedPrincipalPolicy>();

  for (const policy of policies) {
    policiesByKey.set(principalPolicyKey(policy), policy);
  }

  return [...policiesByKey.values()];
}

export async function loadPrincipalPoliciesForContainerPath(
  path: readonly AccessManifestBundleWire[],
): Promise<VerifiedPrincipalPolicy[]> {
  const principalPolicies = await Promise.all(
    path.flatMap((bundle) =>
      asVerifiedContainerManifest(bundle).state.referencedPrincipalHeads.map(
        (reference) =>
          loadVerifiedPrincipalPolicy(
            db,
            reference.principalType,
            reference.principalId,
          ),
      ),
    ),
  );

  return uniquePrincipalPolicies(principalPolicies);
}

export function userRecipientKeysFromRecipientTargets(
  recipientTargets: readonly VerifiedContainerKekState["recipientTargets"][number][],
): ContainerUserRecipientKey[] {
  return recipientTargets
    .filter((target) => target.recipientKind === "user")
    .map((target) => {
      const parsed = parseUserRecipientKeyEpochId(target.recipientKeyEpochId);
      if (!parsed) {
        throw new Error(
          `Expected user recipientKeyEpochId, got ${target.recipientKeyEpochId}`,
        );
      }
      return {
        userId: target.recipientId,
        userDeviceStateHash: parsed.userDeviceStateHash,
        userKeyEpoch: parsed.userKeyEpoch,
        recipientKeyEpochId: target.recipientKeyEpochId,
        recipientKeyFingerprint: target.recipientKeyFingerprint,
      };
    });
}

export function userRecipientKeysFromKekTargets(
  kekState: VerifiedContainerKekState,
): ContainerUserRecipientKey[] {
  return userRecipientKeysFromRecipientTargets(kekState.recipientTargets);
}

export function createContainerKeyWrapForRecipientTarget(input: {
  readonly containerKeyEpochId: string;
  readonly recipientTarget: VerifiedContainerKekState["recipientTargets"][number];
  readonly wrapManifestHash: string;
}): ContainerKeyWrap {
  return {
    containerKeyEpochId: input.containerKeyEpochId,
    recipientKind: input.recipientTarget.recipientKind,
    recipientId: input.recipientTarget.recipientId,
    recipientKeyEpochId: input.recipientTarget.recipientKeyEpochId,
    recipientKeyFingerprint: input.recipientTarget.recipientKeyFingerprint,
    kemCipherText: `kem:${input.containerKeyEpochId}:${input.recipientTarget.recipientId}`,
    wrappedKey: `wrapped:${input.containerKeyEpochId}:${input.recipientTarget.recipientId}`,
    wrapManifestHash: input.wrapManifestHash,
  };
}

export async function bootstrapRoot(
  owner: TestUser,
): Promise<StoredRootFixture> {
  const rootContainer = await getRootContainerForUser(owner.userId);
  const storedKeyEpoch = await getCurrentContainerKeyEpoch(
    rootContainer.id,
    db,
  );
  const keyEpoch = toContainerKeyEpoch(storedKeyEpoch);
  const bundle = await getAccessManifestBundle(keyEpoch.accessManifestHash, db);
  invariant(bundle, "expected registered root container manifest");
  const wraps = (await listContainerKeyWraps(keyEpoch.id, db)).map(
    toContainerKeyWrap,
  );
  const adminPolicy = await loadVerifiedPrincipalPolicy(
    db,
    "group",
    rootContainer.adminGroupId,
  );
  const kekState = await verifyKekState({
    bundle: bundle as unknown as AccessManifestBundleWire,
    keyEpoch,
    principalPolicies: [adminPolicy],
    wraps,
  });

  return {
    bundle: bundle as unknown as AccessManifestBundleWire,
    kekState,
    principalPolicies: [adminPolicy],
  };
}

/** A fresh registered, signed-in owner and its bootstrapped root container. */
export async function registeredRoot(): Promise<{
  readonly owner: TestUser;
  readonly root: StoredRootFixture;
}> {
  const owner = await registeredUser();
  return { owner, root: await bootstrapRoot(owner) };
}

/** A fresh owner's root container and one document created in it. */
export async function registeredRootDocument() {
  const { owner, root } = await registeredRoot();
  return { created: await createDocument({ owner, root }), owner, root };
}

/**
 * Acknowledgements name the committed manifest by hash; tests chaining the
 * next mutation read the signed bundle back from the store.
 */
export async function accessManifestFromContainerResponse(
  response:
    | Pick<ContainerReciteResponse, "manifestHead">
    | Pick<StoredContainerMutation, "accessManifest" | "manifestHead">,
): Promise<AccessManifestBundleWire> {
  if ("accessManifest" in response) return response.accessManifest;
  return storedContainerManifestBundle(response.manifestHead.manifestHash);
}

/** The committed KEK state an acknowledgement names, read from the store. */
export async function kekStateFromContainerResponse(
  response: ContainerMutationResponse | StoredContainerMutation,
): Promise<VerifiedContainerKekState> {
  const stored =
    "wraps" in response.containerKek
      ? response
      : await withStoredContainerMutation(response);
  return stored.containerKek as unknown as VerifiedContainerKekState;
}

export async function createContainerManifestBundle(
  state: ContainerAccessManifestState,
  event: VerifiedAccessEvent,
): Promise<AccessManifestBundleWire> {
  const manifest = await deriveContainerAccessManifest(state);

  return {
    event: event as unknown as Record<string, unknown>,
    manifest: manifest as unknown as Record<string, unknown>,
    manifestHash: await computeAccessManifestHash(manifest),
    state: state as unknown as Record<string, unknown>,
  };
}

export function createContainerKeyEpoch(input: {
  readonly containerKeyEpochId: string;
  readonly keyEpoch: number;
  readonly manifest: AccessManifestBundleWire;
  readonly parentKekState: VerifiedContainerKekState;
}): ContainerKeyEpoch {
  const verifiedManifest = asVerifiedContainerManifest(input.manifest);

  return {
    id: input.containerKeyEpochId,
    containerId: verifiedManifest.state.containerId,
    keyEpoch: input.keyEpoch,
    accessManifestHash: verifiedManifest.manifestHash,
    parentContainerKeyEpochId: input.parentKekState.containerKeyEpochId,
    createdByEventHash: verifiedManifest.event.eventHash,
    createdByManifestHash: verifiedManifest.manifestHash,
  };
}

export function createContainerKeyWrap(input: {
  readonly containerKeyEpochId: string;
  readonly parentKekState: VerifiedContainerKekState;
  readonly wrapManifestHash: string;
}): ContainerKeyWrap {
  return {
    containerKeyEpochId: input.containerKeyEpochId,
    recipientKind: "container",
    recipientId: input.parentKekState.containerId,
    recipientKeyEpochId: input.parentKekState.containerKeyEpochId,
    recipientKeyFingerprint: input.parentKekState.keyEpochHash,
    kemCipherText: `kem:${input.containerKeyEpochId}`,
    wrappedKey: `wrapped:${input.containerKeyEpochId}`,
    wrapManifestHash: input.wrapManifestHash,
  };
}
export {
  createDocument,
  createDocumentRequest,
} from "./keyingWriterProjectionDocument";
