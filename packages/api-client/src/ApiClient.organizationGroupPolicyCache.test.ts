import { expect } from "bun:test";
import { HttpResponse, http } from "msw";
import {
  createContainerWriterProjectionResponse,
  createDocumentWriterProjectionResponse,
  createOrganizationGroupRequest,
  createPrincipalPolicyRequest,
} from "../test/helpers/apiClientTestFactories";
import {
  apiBaseUrl,
  createDeferred,
  server,
  testApiClient,
} from "../test/helpers/apiClientTestHarness";
import {
  principalPolicyBundleResponseFor,
  principalPolicyPageResponse,
} from "../test/helpers/principalPolicyPage";
import {
  encodeSingleContainerProjectionBatch,
  encodeSingleDocumentProjectionBatch,
} from "../test/helpers/writerProjectionWireTestHelpers";
import { ApiClient } from "./ApiClient";

const organizationId = "11111111-1111-4111-8111-111111111111";

function groupMutationResponse(
  groupId: string,
  organizationPolicy: ReturnType<typeof principalPolicyBundleResponseFor>,
) {
  return {
    group: {
      createdAt: "2026-05-12T12:00:00.000Z",
      currentState: {
        keyEpoch: 1,
        keyFingerprint: "key-fingerprint",
        memberCount: 1,
        stateHash: "group-state-hash",
        version: 1,
      },
      groupId,
      isBuiltin: false,
      name: "Operators",
      organizationId,
    },
    organizationPolicy: { ...organizationPolicy, containerMutations: [] },
  };
}

async function assertMutationEvictsInFlightPolicyReads(
  mutation: "commit" | "create" | "delete",
) {
  const groupRequest = createOrganizationGroupRequest();
  const groupId = groupRequest.groupId;
  const policyRequest = createPrincipalPolicyRequest();
  const policies = (hash: string) => ({
    organization: principalPolicyBundleResponseFor(
      "organization",
      organizationId,
      hash,
    ),
    group: principalPolicyBundleResponseFor("group", groupId, hash),
  });
  const stale = policies("stale-state-hash");
  const fresh = policies("fresh-state-hash");
  const organizationReadStarted = createDeferred<void>();
  const groupReadStarted = createDeferred<void>();
  const releaseStaleReads = createDeferred<void>();
  const policyReadCounts = new Map<string, number>();
  let containerProjectionReads = 0;
  let documentProjectionReads = 0;

  server.use(
    http.get(
      `${apiBaseUrl}/principals/:principalType/:principalId/policy`,
      async ({ params }) => {
        const { principalId, principalType } = params;
        const key = `${principalType}:${principalId}`;
        const count = (policyReadCounts.get(key) ?? 0) + 1;
        policyReadCounts.set(key, count);
        if (count === 1) {
          if (principalType === "organization") {
            organizationReadStarted.resolve();
          } else {
            groupReadStarted.resolve();
          }
          await releaseStaleReads.promise;
          return HttpResponse.json(
            principalPolicyPageResponse(
              principalType === "organization"
                ? stale.organization
                : stale.group,
            ),
          );
        }
        return HttpResponse.json(
          principalPolicyPageResponse(
            principalType === "organization" ? fresh.organization : fresh.group,
          ),
        );
      },
    ),
    http.post(`${apiBaseUrl}/containers/writer-projections/query`, () => {
      containerProjectionReads += 1;
      return HttpResponse.json(
        encodeSingleContainerProjectionBatch(
          createContainerWriterProjectionResponse(),
        ),
      );
    }),
    http.post(`${apiBaseUrl}/documents/writer-projections/query`, () => {
      documentProjectionReads += 1;
      return HttpResponse.json(
        encodeSingleDocumentProjectionBatch(
          createDocumentWriterProjectionResponse(),
        ),
      );
    }),
    http.post(`${apiBaseUrl}/organizations/:organizationId/groups`, () =>
      HttpResponse.json(groupMutationResponse(groupId, fresh.organization)),
    ),
    http.delete(
      `${apiBaseUrl}/organizations/:organizationId/groups/:groupId`,
      () =>
        HttpResponse.json({
          deleted: true,
          groupId,
          organizationId,
          organizationPolicy: { ...fresh.organization, containerMutations: [] },
        }),
    ),
    http.put(
      `${apiBaseUrl}/organizations/:organizationId/groups/:groupId/policy-commit`,
      () =>
        HttpResponse.json({
          groupPolicy: { ...fresh.group, containerMutations: [] },
          organizationPolicy: { ...fresh.organization, containerMutations: [] },
        }),
    ),
  );

  const client = new ApiClient(apiBaseUrl);
  const staleOrganizationRead = client.getCurrentPrincipalPolicy(
    "organization",
    organizationId,
  );
  const staleGroupRead = client.getCurrentPrincipalPolicy("group", groupId);
  await Promise.all([
    organizationReadStarted.promise,
    groupReadStarted.promise,
  ]);

  if (mutation === "create" || mutation === "commit") {
    await client.getContainerWriterProjection("container-1");
    await client.getDocumentWriterProjection("document-1");
    if (mutation === "create") {
      await client.createOrganizationGroup(organizationId, {
        ...groupRequest,
        organizationPolicy: policyRequest,
      });
    } else {
      await client.commitOrganizationGroupPolicy(organizationId, groupId, {
        groupPolicy: policyRequest,
        organizationPolicy: policyRequest,
      });
    }
  } else {
    await client.deleteOrganizationGroup(organizationId, groupId, {
      organizationPolicy: policyRequest,
    });
  }

  const freshOrganizationRead = client.getCurrentPrincipalPolicy(
    "organization",
    organizationId,
  );
  const freshGroupRead = client.getCurrentPrincipalPolicy("group", groupId);
  releaseStaleReads.resolve();

  await expect(
    Promise.all([freshOrganizationRead, freshGroupRead]),
  ).resolves.toEqual([fresh.organization, fresh.group]);
  await expect(
    Promise.all([staleOrganizationRead, staleGroupRead]),
  ).resolves.toEqual([stale.organization, stale.group]);
  expect(policyReadCounts).toEqual(
    new Map([
      [`organization:${organizationId}`, 2],
      [`group:${groupId}`, 2],
    ]),
  );

  if (mutation === "create" || mutation === "commit") {
    await client.getContainerWriterProjection("container-1");
    await client.getDocumentWriterProjection("document-1");
    expect(containerProjectionReads).toBe(2);
    expect(documentProjectionReads).toBe(2);
  }
}

testApiClient(
  "group creation evicts in-flight policy reads and writer projections",
  () => assertMutationEvictsInFlightPolicyReads("create"),
);

testApiClient(
  "group policy commits evict in-flight policy reads and writer projections",
  () => assertMutationEvictsInFlightPolicyReads("commit"),
);

testApiClient("group deletion evicts in-flight policy reads", () =>
  assertMutationEvictsInFlightPolicyReads("delete"),
);
