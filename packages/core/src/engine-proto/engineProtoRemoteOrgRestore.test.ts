import { describe, expect, test } from "bun:test";
import type { EngineRemoteOrgWorkflowInput } from "../engine/engineRemoteOrgWorkflowTypes";
import { RemoteOrgWorkflowOperation } from "../generated/tearleads/engine/v1/remote_types_pb";
import {
  assertRemoteRoundTrips,
  DSA_KEYS,
  type ExpectedRemoteOutcome,
  ORG_ID,
  openAuthedRemoteHost,
  SIG_PUB_B64,
  USER_ID,
} from "./engineProtoRemoteContainerOrg.testUtils";
import { buildRemoteOrgWorkflowRequest } from "./engineProtoRemoteOrgMappers";

describe("Typed Protobuf RemoteOrgWorkflow store-restore mappers", () => {
  test("maps nativeSubscriptionRestore on provision and completion without altering purged replacement", () => {
    const purgedFinalize = buildRemoteOrgWorkflowRequest({
      finalizeReplacement: true,
      operation: "createOrganization",
      replacementSignerPublicKeyBase64: SIG_PUB_B64,
      replacesOrganizationId: ORG_ID,
      userId: USER_ID,
    });
    expect(purgedFinalize.request).toMatchObject({
      finalizeReplacement: true,
      operation: RemoteOrgWorkflowOperation.CREATE_ORGANIZATION,
      replacementSignerPublicKey: DSA_KEYS.publicKey,
      replacesOrganizationId: ORG_ID,
      userId: USER_ID,
    });
    expect(purgedFinalize.request.nativeSubscriptionRestore).toBeUndefined();

    const completeRestore = buildRemoteOrgWorkflowRequest({
      finalizeReplacement: true,
      nativeSubscriptionRestore: true,
      operation: "createOrganization",
      organizationId: ORG_ID,
      userId: USER_ID,
    });
    expect(completeRestore.request).toMatchObject({
      finalizeReplacement: true,
      nativeSubscriptionRestore: true,
      operation: RemoteOrgWorkflowOperation.CREATE_ORGANIZATION,
      organizationId: ORG_ID,
      userId: USER_ID,
    });
    expect(completeRestore.request.replacesOrganizationId).toBeUndefined();

    const provisionRestore = buildRemoteOrgWorkflowRequest({
      nativeSubscriptionRestore: true,
      operation: "provisionOrganization",
      organizationProfileName: "Restored Subscription",
      userId: USER_ID,
    });
    expect(provisionRestore.request).toMatchObject({
      nativeSubscriptionRestore: true,
      operation: RemoteOrgWorkflowOperation.PROVISION_ORGANIZATION,
      organizationProfileName: "Restored Subscription",
      userId: USER_ID,
    });

    const ordinaryProvision = buildRemoteOrgWorkflowRequest({
      operation: "provisionOrganization",
      userId: USER_ID,
    });
    expect(ordinaryProvision.request.nativeSubscriptionRestore).toBe(false);

    type ProvisionInput = Extract<
      EngineRemoteOrgWorkflowInput,
      { readonly operation: "provisionOrganization" }
    >;
    type CombinedProvision = {
      readonly nativeSubscriptionRestore: true;
      readonly operation: "provisionOrganization";
      readonly replacesOrganizationId: string;
      readonly userId: string;
    };
    const combinedProvisionRejected: CombinedProvision extends ProvisionInput
      ? false
      : true = true;
    expect(combinedProvisionRejected).toBe(true);
  });

  test("store-restore completion completes locally with zero HTTP steps", () => {
    const host = openAuthedRemoteHost();
    try {
      const cases: ReadonlyArray<
        readonly [EngineRemoteOrgWorkflowInput, ExpectedRemoteOutcome]
      > = [
        [
          {
            finalizeReplacement: true,
            nativeSubscriptionRestore: true,
            operation: "createOrganization",
            organizationId: ORG_ID,
            userId: USER_ID,
          },
          { kind: "local", ok: true },
        ],
        [
          {
            finalizeReplacement: true,
            nativeSubscriptionRestore: true,
            operation: "createOrganization",
            organizationId: ORG_ID,
            userId: "66666666-6666-4666-8666-666666666666",
          },
          { errorIncludes: "session user", kind: "local", ok: false },
        ],
      ];
      assertRemoteRoundTrips(host, "remoteOrgWorkflow", cases, (input) =>
        host.remoteOrgWorkflow(input),
      );
    } finally {
      host.close();
    }
  });
});
