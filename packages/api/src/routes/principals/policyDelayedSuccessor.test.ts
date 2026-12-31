import { expect, test } from "bun:test";
import { verifyPrincipalPolicyBundle } from "@tearleads/crypto";
import { createTestUser } from "@tearleads/test-utils";
import {
  isCommitOrganizationGroupPolicyResponse,
  isPrincipalPolicyBundleResponse,
} from "@tearleads/validators/response";
import invariant from "invariant";
import { createOrganizationGroupAndAssert } from "../../../test/helpers/organizations/groupRouteFixtures";
import {
  addUserToAdminGroup,
  getCurrentOrganizationAdminAuthority,
} from "../../../test/helpers/organizations/organizationAdmin";
import { toPrincipalStateExternalAuthority } from "../../../test/helpers/principalState";
import { signGroupPolicyForActor } from "../../../test/helpers/principals/policyFixtures";
import { requestPreparedPrincipalPolicy } from "../../../test/helpers/principals/principalHistoryRequest";
import { submitOrganizationGroupPolicyCommit } from "../../../test/helpers/principals/principalPolicy";
import {
  registerAndAuthenticateWithOrganization,
  registerUser,
} from "../../../test/helpers/registerUser";

test("an honest group history remains readable across an intervening Admins advance", async () => {
  const actor = createTestUser();
  const replacement = createTestUser();
  const organizationId = await registerAndAuthenticateWithOrganization(actor);
  await registerUser(replacement);
  const { groupId } = await createOrganizationGroupAndAssert({
    actor,
    includeActorAsAdmin: false,
    name: "Delayed group",
    organizationId,
  });

  async function fetchPolicy(principalId: string) {
    const response = await requestPreparedPrincipalPolicy(
      `/principals/group/${principalId}/policy`,
      { headers: { Authorization: `Bearer ${actor.token}` } },
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    invariant(isPrincipalPolicyBundleResponse(body), "expected policy bundle");
    return body;
  }

  const initial = await fetchPolicy(groupId);
  const signerPublicKeys = [actor, replacement].map((user) => ({
    userId: user.userId,
    signingKeyFingerprint: user.fingerprint,
    signingPublicKey: user.signing.signingPublicKey,
  }));
  async function verifyAtInitialCheckpoint() {
    const authority =
      await getCurrentOrganizationAdminAuthority(organizationId);
    const admins = await verifyPrincipalPolicyBundle({
      bundle: await fetchPolicy(authority.principalId),
      signerPublicKeys,
    });
    invariant(admins.ok, "expected verified Admins history");
    return verifyPrincipalPolicyBundle({
      bundle: await fetchPolicy(groupId),
      signerPublicKeys,
      externalAuthority: {
        currentHead: authority,
        states: (admins.value.history ?? []).map((entry) => ({
          head: toPrincipalStateExternalAuthority(entry.state),
          projection: entry.projection,
        })),
      },
      localCheckpoint: {
        principalType: "group",
        principalId: groupId,
        version: initial.currentState.version,
        stateHash: initial.currentState.stateHash,
      },
    });
  }

  async function advanceGroup() {
    const previous = await fetchPolicy(groupId);
    const successor = await signGroupPolicyForActor({
      actor,
      externalAuthority:
        await getCurrentOrganizationAdminAuthority(organizationId),
      keyEpoch: previous.currentState.keyEpoch + 1,
      members: [],
      projection: [],
      prevStateHash: previous.currentState.stateHash,
      principalId: groupId,
      version: previous.currentState.version + 1,
    });
    const response = await submitOrganizationGroupPolicyCommit({
      actor,
      groupId,
      groupPolicy: successor,
      organizationId,
    });
    expect(response.status).toBe(200);
    expect(isCommitOrganizationGroupPolicyResponse(await response.json())).toBe(
      true,
    );
  }

  expect((await verifyAtInitialCheckpoint()).ok).toBe(true);
  await advanceGroup();
  await addUserToAdminGroup({ actor, member: replacement, organizationId });
  // The device missed the group successor before Admins advanced. Its old
  // checkpoint must accept that successor, and later chains containing it.
  const delayed = await verifyAtInitialCheckpoint();
  invariant(delayed.ok, "expected delayed successor to verify");
  expect(delayed.value.version).toBe(initial.currentState.version + 1);
  await advanceGroup();
  const final = await verifyAtInitialCheckpoint();
  invariant(final.ok, "expected delayed history to verify");
  expect(final.value.version).toBe(initial.currentState.version + 2);
});
