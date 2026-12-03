import { expect, test } from "bun:test";
import { createMockRequestFailure } from "@tearleads/test-utils";
import { CONTAINER_MUTATION_ERROR_CODES } from "@tearleads/validators/response";
import { createAuthorityRecoveryFixture } from "../../../../test/helpers/data/principalAuthorityRecovery";
import {
  policyBundleAfterMutation,
  policyReceiptFromBundle,
} from "../../../../test/helpers/data/principalPolicyFixtures";
import { createSyntheticUserEncryptionKeyTarget } from "../../../../test/helpers/data/userEncryptionKeyFixtures";
import {
  createRemovalFixture,
  echoMutation,
  mutationObjectIds,
  stubRekeyRequest,
} from "../../../../test/helpers/workflows/groupRemovalCarryFixture";
import { withPrincipalPolicies } from "../../../../test/helpers/workflows/principalPolicyServiceFixture";
import { principalGrantRetirements } from "../../../data/sqlite/schema/principalGrantRetirementSchema";
import { createRuntimeCurrentGroupMutation } from "../principalMutations/runtimeCurrentGroupMutation";
import { commitCurrentGroupPolicyMutation } from "./commitCurrentGroupPolicyMutation";
import { buildRemoveGroupUserPolicyRequest } from "./groupPolicyRequests";

test.each(["carry", "stale"] as const)(
  "current commit retains the rebuilt batch and retirements after %s before acknowledgement",
  async (mode) => {
    const beforeCarry = crypto.randomUUID();
    const afterCarry = crypto.randomUUID();
    const fixture = await createRemovalFixture({
      grantedContainerIds: [beforeCarry, afterCarry],
    });
    const f = await createAuthorityRecoveryFixture({
      directory: fixture.getOrganizationPolicy(),
      admin: fixture.adminPolicy,
      group: fixture.getCurrentPolicy(),
      organizationId: fixture.organizationId,
      resolveTrustedUserIdentity: fixture.resolveTrustedUserIdentity,
    });
    const submissions: string[][] = [];
    const carried = ["carried-upper", "carried-lower"];
    let retirements = [beforeCarry];
    let acknowledged = false;
    const apiClient = f.apiClient;
    apiClient.commitOrganizationGroupPolicyResult = async (
      _org,
      _group,
      request,
    ) => {
      const ids = mutationObjectIds(request.groupPolicy.containerMutations);
      submissions.push(ids);
      if (submissions.length === 1)
        return createMockRequestFailure({
          status: 409,
          message: "Container rotation must carry its descendant rekeys",
          code:
            mode === "carry"
              ? CONTAINER_MUTATION_ERROR_CODES.descendantRekeysRequired
              : CONTAINER_MUTATION_ERROR_CODES.stateStale,
          requiredContainerIds: carried,
        });
      return {
        ok: true,
        data: {
          groupPolicy: policyReceiptFromBundle({
            ...(await policyBundleAfterMutation({
              previous: fixture.getCurrentPolicy(),
              mutation: request.groupPolicy,
            })),
            containerMutations: (await Promise.all(
              (request.groupPolicy.containerMutations ?? []).map(echoMutation),
            )) as never,
          }),
          organizationPolicy: policyReceiptFromBundle(
            await policyBundleAfterMutation({
              previous: fixture.getOrganizationPolicy(),
              mutation: request.organizationPolicy,
            }),
          ),
        },
      };
    };
    const mutate = createRuntimeCurrentGroupMutation(
      withPrincipalPolicies(
        {
          apiClient: {
            getPrincipalPolicyPages:
              apiClient.getPrincipalPolicyPages.bind(apiClient),
            recoverPendingPrincipalMutation: async () => {},
          },
          infra: { execSql: f.options.execSql },
          resolveTrustedUserIdentity: fixture.resolveTrustedUserIdentity,
          util: { reportSecurityIncident: async () => {} },
        },
        async (work) =>
          work({
            protection: f.options.protection,
            stillCurrent: () => true,
          }),
      ),
    );
    try {
      if (!mutate) throw new Error("Missing current mutation runtime");
      const remaining = await fixture.resolveTrustedUserIdentity(
        fixture.signerUserId,
      );
      if (!remaining) throw new Error("Missing remaining member");
      const response = await mutate(
        { ...fixture, stillCurrent: () => true },
        async (context) => {
          const request = await buildRemoveGroupUserPolicyRequest({
            ...context,
            signerUserId: fixture.signerUserId,
            signingFingerprint: fixture.signingFingerprint,
            signingKeyPair: fixture.signingKeyPair,
            remainingUserEncryptionKeys: [
              await createSyntheticUserEncryptionKeyTarget({
                publicKey: remaining.encapsulationPublicKey,
                userId: remaining.userId,
              }),
            ],
            remainingUsers: [remaining],
            removedUserId: fixture.removedUserId,
          });
          return commitCurrentGroupPolicyMutation({
            currentUserSecretKey: null,
            ...fixture,
            apiClient,
            context,
            request,
            prepareContainerMutations: async () => ({
              plans: [],
              requests: [stubRekeyRequest("rematerialized")],
              get retiredContainerIds() {
                return retirements;
              },
              carry: async (required) => {
                expect(mode).toBe("carry");
                expect(required).toEqual(carried);
                retirements = [afterCarry];
                return ["rematerialized", ...required].map(stubRekeyRequest);
              },
              refreshAfterConflict: async () => {
                expect(mode).toBe("stale");
                retirements = [afterCarry];
                return ["rematerialized", ...carried].map(stubRekeyRequest);
              },
              acknowledge: async (responses) => {
                expect(responses.map((entry) => entry.containerId)).toEqual([
                  "rematerialized",
                  ...carried,
                ]);
                expect(
                  await f.db.select().from(principalGrantRetirements),
                ).toMatchObject([
                  {
                    containerId: afterCarry,
                    organizationId: fixture.organizationId,
                  },
                ]);
                acknowledged = true;
              },
            }),
          });
        },
      );
      expect(submissions).toEqual([
        ["rematerialized"],
        ["rematerialized", ...carried],
      ]);
      expect(acknowledged).toBe(true);
      expect(await f.db.select().from(principalGrantRetirements)).toEqual([
        {
          containerId: afterCarry,
          organizationId: fixture.organizationId,
          principalId: fixture.groupId,
          policyStateHash: response.head.stateHash,
        },
      ]);
    } finally {
      f.close();
      fixture.close();
    }
  },
  15_000,
);
