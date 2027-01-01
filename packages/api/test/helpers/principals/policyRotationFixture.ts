import { expect } from "bun:test";
import { generateKemSeedAndKeyPair } from "@tearleads/crypto";
import { base64ToBytes } from "@tearleads/encoding";
import { createTestUser } from "@tearleads/test-utils";
import { isCommitOrganizationGroupPolicyResponse } from "@tearleads/validators/response";
import invariant from "invariant";
import { authenticate } from "../authenticate";
import { buildContainerGrantRequest } from "../containers/containerGrantMutation";
import { buildPrincipalGrantRefreshRequest } from "../containers/containerGrantRefresh";
import { buildRekeyRequest } from "../containers/containerMutationRotations";
import { buildRootContainerRekeyMutation } from "../containers/containerRekey";
import { createChildContainer } from "../keyingWriterProjectionChild";
import {
  accessManifestFromContainerResponse,
  bootstrapRoot,
  kekStateFromContainerResponse,
} from "../keyingWriterProjectionKit";
import { withGroupMembershipContainerMutations } from "../organizations/organizationMembershipGrants";
import { registerUser } from "../registerUser";
import { requestPreparedPrincipalPolicy } from "./principalHistoryRequest";
import {
  createSignedPrincipalState,
  getDefaultOrganizationId,
  submitOrganizationGroupPolicyCommit,
} from "./principalPolicy";
import { deriveVerifiedSuccessorPolicy } from "./principalPolicyFixture";
import { postJsonAs } from "./principalRouteFixtures";

export async function prepareRotation(
  input: {
    rotateKey?: boolean;
    /** Runs before the rotation is signed, since it may advance the root head. */
    beforeSigning?: (
      owner: ReturnType<typeof createTestUser>,
      root: Awaited<ReturnType<typeof bootstrapRoot>>,
    ) => Promise<Awaited<ReturnType<typeof bootstrapRoot>>>;
  } = {},
) {
  const owner = createTestUser();
  await registerUser(owner);
  await authenticate(owner);
  const bootstrapped = await bootstrapRoot(owner);
  const root = input.beforeSigning
    ? await input.beforeSigning(owner, bootstrapped)
    : bootstrapped;
  const currentPolicy = root.principalPolicies[0];
  if (!currentPolicy) {
    throw new Error("Expected the root Admins policy");
  }
  const rotatesKey = input.rotateKey ?? true;
  const generatedPrincipalKem = generateKemSeedAndKeyPair();
  const principalKem = rotatesKey
    ? generatedPrincipalKem
    : {
        publicKey: base64ToBytes(currentPolicy.state.encapsulationPublicKey),
        secretKey: generatedPrincipalKem.secretKey,
      };
  const signed = await createSignedPrincipalState({
    principalType: currentPolicy.principalType,
    principalId: currentPolicy.principalId,
    principalKem,
    version: currentPolicy.version + 1,
    prevStateHash: currentPolicy.stateHash,
    keyEpoch: currentPolicy.keyEpoch + (rotatesKey ? 1 : 0),
    members: currentPolicy.projection.map((member) => ({
      userId: member.userId,
    })),
    projection: [...currentPolicy.projection],
    grants: [...currentPolicy.grants],
    signerUserId: owner.userId,
    signerUserKeyFingerprint: owner.fingerprint,
    signingPrivateKey: owner.signing.signingPrivateKey,
  });
  const nextPolicy = await deriveVerifiedSuccessorPolicy({
    currentPolicy,
    previousHistory: [
      {
        state: currentPolicy.state,
        projection: currentPolicy.projection,
        grants: currentPolicy.grants,
      },
    ],
    signedState: signed,
  });
  const rootRekey = rotatesKey
    ? await buildRootContainerRekeyMutation({
        previous: root,
        replacementPrincipalPolicy: nextPolicy,
        signer: owner,
      })
    : {
        bundle: root.bundle,
        request: await buildPrincipalGrantRefreshRequest({
          parentKekState: null,
          previous: root.bundle,
          previousContainerPath: [root.bundle],
          previousKekState: root.kekState,
          replacementPrincipalPolicy: nextPolicy,
          signer: owner,
        }),
        kekState: root.kekState,
      };
  const dependentPolicy = await withGroupMembershipContainerMutations({
    actor: owner,
    containerIds: currentPolicy.grants
      .filter((grant) => grant.containerId !== root.kekState.containerId)
      .map((grant) => grant.containerId),
    currentPolicy,
    signedState: signed,
  });
  const metadataMutations = dependentPolicy.containerMutations ?? [];
  if (metadataMutations.length !== 1) {
    throw new Error("Expected exactly one metadata mutation");
  }
  return {
    containerMutations: [rootRekey.request, ...metadataMutations],
    currentPolicy,
    metadataMutations,
    nextPolicy,
    owner,
    root,
    rootRekey,
    signed,
  };
}

export async function putPolicy(
  input: Awaited<ReturnType<typeof prepareRotation>>,
  containerMutations = input.containerMutations,
) {
  return submitOrganizationGroupPolicyCommit({
    actor: input.owner,
    groupId: input.nextPolicy.principalId,
    groupPolicy: {
      state: input.signed.state,
      encryptedPayload: input.signed.encryptedPayload,
      projection: input.signed.projection,
      grants: input.signed.grants,
      memberEnvelopes: input.signed.memberEnvelopes,
      containerMutations,
    },
    organizationId: await getDefaultOrganizationId(input.owner.userId),
  });
}

/**
 * Prepares a rotated root policy with a two-level child chain (`upper -> lower`)
 * where `lower` holds a direct user grant, making `upper` a required carried rekey.
 */
export async function prepareTwoLevelCarriedRekeyTree() {
  const grantee = createTestUser();
  await registerUser(grantee);
  await authenticate(grantee);

  let tree: {
    upper: string;
    upperBundle: Awaited<
      ReturnType<typeof accessManifestFromContainerResponse>
    >;
    upperKek: Awaited<ReturnType<typeof kekStateFromContainerResponse>>;
  } | null = null;
  const prepared = await prepareRotation({
    beforeSigning: async (owner, root) => {
      const upper = await createChildContainer({ parent: root, signer: owner });
      const upperBundle = await accessManifestFromContainerResponse(upper);
      const upperKek = await kekStateFromContainerResponse(upper);
      const lower = await createChildContainer({
        parent: { bundle: upperBundle, kekState: upperKek },
        parentPath: [root.bundle],
        signer: owner,
      });
      const lowerBundle = await accessManifestFromContainerResponse(lower);
      const granted = await postJsonAs(
        owner,
        `/containers/${lower.containerId}/share`,
        await buildContainerGrantRequest({
          parentKekState: upperKek,
          previous: lowerBundle,
          previousContainerPath: [root.bundle, upperBundle, lowerBundle],
          previousKekState: await kekStateFromContainerResponse(lower),
          recipient: grantee,
          signer: owner,
        }),
      );
      expect(granted.status, (await granted.clone().text()).slice(0, 300)).toBe(
        200,
      );
      tree = {
        upper: upper.containerId,
        upperBundle,
        upperKek,
      };
      // Creating children never moves the root's head or epoch.
      return root;
    },
  });
  invariant(tree, "expected carried-rekey tree");
  const { upper, upperBundle, upperKek } = tree;
  // Signed against the root epoch the same batch mints; the path cites the
  // policy this very batch rotates, so like the root rekey it must cite the
  // successor.
  const carriedUpper = await buildRekeyRequest({
    parentKekState: prepared.rootRekey.kekState,
    previous: upperBundle,
    previousContainerPath: [prepared.rootRekey.bundle, upperBundle],
    previousKekState: upperKek,
    replacementPrincipalPolicy: prepared.nextPolicy,
    signer: prepared.owner,
  });
  return {
    carriedUpper,
    prepared,
    upper,
  };
}

export async function commitAndCapturePreparedPolicy(
  submit: (request: typeof requestPreparedPrincipalPolicy) => Promise<Response>,
) {
  let originalRequest: { path: string; init: RequestInit } | undefined;
  const committed = await submit((path, init) => {
    originalRequest = { init, path };
    return requestPreparedPrincipalPolicy(path, init);
  });
  expect(committed.status, (await committed.clone().text()).slice(0, 300)).toBe(
    200,
  );
  const committedBody: unknown = await committed.json();
  invariant(
    isCommitOrganizationGroupPolicyResponse(committedBody) && originalRequest,
    "expected committed policy response",
  );
  return { committedBody, originalRequest };
}

export async function expectExactPreparedPolicyReplay(
  originalRequest: { readonly path: string; readonly init: RequestInit },
  committedBody: unknown,
): Promise<void> {
  const replayed = await requestPreparedPrincipalPolicy(
    originalRequest.path,
    originalRequest.init,
  );
  expect(replayed.status, (await replayed.clone().text()).slice(0, 300)).toBe(
    200,
  );
  expect(await replayed.json()).toEqual(committedBody);
}
