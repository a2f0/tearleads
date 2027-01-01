import { expect } from "bun:test";
import { db } from "@tearleads/api-shared/postgres";
import {
  groups,
  principalMembershipProjection,
} from "@tearleads/api-shared/schema";
import {
  computePrincipalStateHash,
  type PrincipalContainerGrant,
  type PrincipalStateExternalAuthority,
} from "@tearleads/crypto";
import { createTestUser, type TestUser } from "@tearleads/test-utils";
import {
  type CommitOrganizationGroupPolicyResponse,
  isCommitOrganizationGroupPolicyResponse,
  PrincipalPolicyBundleResponseSchema,
} from "@tearleads/validators/response";
import { eq } from "drizzle-orm";
import invariant from "invariant";
import { getCurrentPrincipalState } from "../../../src/access/read/principalStateStore";
import { routeApp } from "../../../src/routeApp";
import { loadAuthoritativeOrganizationGroupHeads } from "../../../src/workflows/organizations/groups/organizationGroupDirectoryValidation";
import { getPrincipalPolicyForStateWithExecutor } from "../../../src/workflows/principals/reads/getCurrentPrincipalPolicy";
import {
  bootstrapRoot,
  buildRootGrantRequest,
} from "../keyingWriterProjectionKit";
import {
  addOrganizationMember,
  getDefaultOrganizationId,
} from "../organizations/organizationMembership";
import {
  getPolicy,
  registerAndAuthenticateUsers,
} from "../principalPolicyReadFixtures";
import { signPrincipalStateBundle } from "../principalState";
import { recoverRegisteredRootKek } from "../registeredRootKek";
import {
  registerAndAuthenticateWithOrganization,
  registeredUser,
} from "../registerUser";
import {
  decodeServedContainerProjectionItem,
  queryContainerWriterProjectionRequest,
} from "../servedWriterProjection";
import {
  type DirectorySignerSpec,
  loadDefaultOrganization,
  signDirectoryPolicySuccessor,
} from "./compoundPolicyFixtures";
import { createSignedPrincipalState } from "./principalPolicy";

export async function expectJsonErrorResponse(
  response: Response,
  status: number,
  error: string,
): Promise<void> {
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ error });
}

export async function postContainerMutationAs(
  actor: TestUser,
  path: string,
  body: unknown,
): Promise<Response> {
  return routeApp.request(path, {
    body: JSON.stringify(body),
    headers: {
      Authorization: `Bearer ${actor.token}`,
      "Content-Type": "application/json",
    },
    method: "POST",
  });
}

export async function setupOwnerAndReaderWithRecoveredRoot() {
  const owner = createTestUser();
  const reader = createTestUser();
  await registerAndAuthenticateUsers(owner, reader);
  const organizationId = await getDefaultOrganizationId(owner.userId);
  const root = await recoverRegisteredRootKek({
    owner,
    root: await bootstrapRoot(owner),
  });
  return { organizationId, owner, reader, root };
}

export async function setupOwnerWithRecoveredRootAndOrganizationPolicy() {
  const owner = createTestUser();
  await registerAndAuthenticateUsers(owner);
  const root = await recoverRegisteredRootKek({
    owner,
    root: await bootstrapRoot(owner),
  });
  const organizationId = Reflect.get(root.bundle.manifest, "organizationId");
  if (typeof organizationId !== "string") {
    throw new Error("Missing organization");
  }
  const organization = PrincipalPolicyBundleResponseSchema.parse(
    await (await getPolicy(owner, "organization", organizationId)).json(),
  );
  return { organization, organizationId, owner, root };
}

export async function expectContainerProjectionDenied(
  containerId: string,
  token: string,
): Promise<void> {
  const denied = await queryContainerWriterProjectionRequest(
    containerId,
    token,
  );
  expect(denied.status).toBe(200);
  expect(
    decodeServedContainerProjectionItem(await denied.json()),
  ).toMatchObject({
    containerId,
    failure: expect.objectContaining({ status: 403 }),
  });
}

export async function expectCommittedGroupPolicyResponse(
  response: Response,
  message = "expected compound policy response",
): Promise<CommitOrganizationGroupPolicyResponse> {
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  invariant(isCommitOrganizationGroupPolicyResponse(body), message);
  return body;
}

export async function insertOrganizationGroupRow(
  organizationId: string,
): Promise<string> {
  const groupId = crypto.randomUUID();
  await db.insert(groups).values({ id: groupId, organizationId });
  return groupId;
}

export async function shareRootWithPeer(
  owner: TestUser,
  peer: TestUser,
): Promise<{
  readonly root: Awaited<ReturnType<typeof bootstrapRoot>>;
  readonly shareResponse: Response;
}> {
  const root = await bootstrapRoot(owner);
  const shareResponse = await postContainerMutationAs(
    owner,
    `/containers/${root.kekState.containerId}/share`,
    await buildRootGrantRequest({
      previous: root.bundle,
      previousKekState: root.kekState,
      recipient: peer,
      signer: owner,
    }),
  );
  expect(shareResponse.status, await shareResponse.clone().text()).toBe(200);
  return { root, shareResponse };
}

export async function setupOrgAdminAndMemberWithGroup() {
  const orgAdmin = createTestUser();
  const organizationId =
    await registerAndAuthenticateWithOrganization(orgAdmin);
  const groupAdmin = await registeredUser();
  await addOrganizationMember({
    actor: orgAdmin,
    member: groupAdmin,
    organizationId,
  });
  const groupId = await insertOrganizationGroupRow(organizationId);
  return { groupAdmin, groupId, orgAdmin, organizationId };
}

export async function tamperProjectionRoleToMember(
  principalId: string,
): Promise<void> {
  await db
    .update(principalMembershipProjection)
    .set({ role: "member" })
    .where(eq(principalMembershipProjection.principalId, principalId));
}

export function signSoloGroupPolicyState(
  actor: TestUser,
  groupId: string,
  overrides: {
    readonly keyEpoch?: number;
    readonly prevStateHash?: string;
    readonly version?: number;
  } = {},
) {
  return createSignedPrincipalState({
    principalType: "group",
    principalId: groupId,
    signerUserId: actor.userId,
    signerUserKeyFingerprint: actor.fingerprint,
    signingPrivateKey: actor.signing.signingPrivateKey,
    members: [{ userId: actor.userId }],
    ...overrides,
  });
}

export async function signGroupSuccessorWithOrganizationDirectory(input: {
  readonly actor: TestUser;
  readonly commitNextGroupHead: boolean;
  readonly externalAuthority?: PrincipalStateExternalAuthority | null;
  readonly grants?: readonly PrincipalContainerGrant[];
  readonly groupId: string;
  readonly groupSignedAt: string;
  readonly orgSignedAt: string;
  readonly payloadCiphertext?: string;
  readonly signer?: DirectorySignerSpec;
}) {
  const organization = await loadDefaultOrganization(input.actor.userId);
  const groupState = await getCurrentPrincipalState("group", input.groupId, db);
  invariant(groupState, "expected group policy state");
  const groupBundle = await getPrincipalPolicyForStateWithExecutor(
    db,
    groupState,
  );
  const groupPolicy = await signPrincipalStateBundle({
    principalType: "group",
    principalId: input.groupId,
    version: groupState.version + 1,
    prevStateHash: groupState.stateHash,
    keyEpoch: groupState.keyEpoch,
    encapsulationPublicKey: groupState.encapsulationPublicKey,
    keyFingerprint: groupState.keyFingerprint,
    members: groupBundle.currentProjection.map(({ userId }) => ({ userId })),
    projection: groupBundle.currentProjection,
    grants: [...(input.grants ?? groupBundle.currentGrants)],
    externalAuthority: input.externalAuthority ?? null,
    payloadCiphertext:
      input.payloadCiphertext ?? groupBundle.currentPayload.ciphertext,
    signedAt: input.groupSignedAt,
    ...(input.signer ? { signerDeviceId: input.signer.signerDeviceId } : {}),
    signerUserId: input.actor.userId,
    signerUserKeyFingerprint:
      input.signer?.signerFingerprint ?? input.actor.fingerprint,
    signingPrivateKey:
      input.signer?.signingPrivateKey ?? input.actor.signing.signingPrivateKey,
    memberEnvelopes: groupBundle.currentMemberEnvelopes.envelopes,
  });
  const nextGroupHead = {
    principalType: "group" as const,
    principalId: input.groupId,
    version: groupPolicy.state.version,
    keyEpoch: groupPolicy.state.keyEpoch,
    stateHash: await computePrincipalStateHash(groupPolicy.state),
    keyFingerprint: groupPolicy.state.keyFingerprint,
  };
  const currentHeads = await loadAuthoritativeOrganizationGroupHeads({
    executor: db,
    organizationId: organization.organizationId,
  });
  const groupHeads = input.commitNextGroupHead
    ? currentHeads.map((head) =>
        head.principalId === nextGroupHead.principalId ? nextGroupHead : head,
      )
    : currentHeads;
  const { organizationPolicy, previousOrganizationStateHash } =
    await signDirectoryPolicySuccessor({
      actor: input.actor,
      groupHeads,
      organization,
      signedAt: input.orgSignedAt,
      ...(input.signer ? { signer: input.signer } : {}),
    });
  return {
    groupPolicy,
    nextGroupHead,
    organization,
    organizationPolicy,
    previousGroupStateHash: groupState.stateHash,
    previousOrganizationStateHash,
  };
}
