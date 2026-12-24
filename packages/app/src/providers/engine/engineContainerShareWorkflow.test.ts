import { describe, expect, test } from "bun:test";
import { UnverifiedUserIdentityError } from "@tearleads/client-sdk";
import {
  createAuthorRuntime,
  createShareWorkflowHarness,
  shareWithBob,
} from "../../../test/helpers/engineContainerShareWorkflowTestHarness";

describe("engineContainerShareWorkflow", () => {
  test("shareWithUser names the person and the signing device, and reads nothing itself", async () => {
    const alice = await createAuthorRuntime("user-alice", {
      enrolledDevice: true,
    });
    const harness = createShareWorkflowHarness({
      enrollment: alice.enrollment,
      onWorkflow: () => ({ data: { ack: {} }, ok: true }),
    });
    expect(await shareWithBob(harness.client, alice.runtime, "write")).toBe(
      true,
    );
    const asked = harness.commands.filter(
      ({ method }) =>
        method !== "getDeviceEnrollment" && method !== "syncInstallCredentials",
    );
    // The page names the device. Its key stays in the engine.
    expect(asked).toEqual([
      {
        input: {
          author: {
            organizationId: "org-1",
            signerDeviceId: "laptop-1",
            signerUserId: "user-alice",
            useEnrolledDeviceSigner: true,
          },
          containerId: "folder-1",
          operation: "share",
          recipient: {
            accessLevel: "write",
            kind: "user",
            userId: "user-bob",
          },
        },
        method: "remoteContainerMutation",
      },
    ]);
  });

  // Live sync goes on with these keys, and it is for the organization that the user is in.
  test("shareWithUser first gives the engine the keys that it lacks, for the open organization", async () => {
    const { runtime } = await createAuthorRuntime("user-alice");
    const harness = createShareWorkflowHarness({
      onWorkflow: () => ({ data: { ack: {} }, ok: true }),
    });
    await shareWithBob(harness.client, {
      ...runtime,
      auth: { ...runtime.auth, organizationId: "org-open" },
    });
    const [first, second] = harness.commands.filter(
      ({ method }) => method !== "getDeviceEnrollment",
    );
    expect(first).toMatchObject({
      credentials: {
        author: { organizationId: "org-open" },
        onlyIfMissing: true,
      },
      method: "syncInstallCredentials",
    });
    expect(second).toMatchObject({
      input: { author: { organizationId: "org-1" } },
      method: "remoteContainerMutation",
    });
  });

  test("shareWithUser says whom nobody vouches for, and why somebody was refused", async () => {
    const alice = await createAuthorRuntime("user-alice");
    const shareAnswered = (data: Readonly<Record<string, unknown>>) =>
      shareWithBob(
        createShareWorkflowHarness({
          onWorkflow: () => ({ data, ok: true }),
        }).client,
        alice.runtime,
      );
    await expect(shareAnswered({ status: "unvouched" })).rejects.toBeInstanceOf(
      UnverifiedUserIdentityError,
    );
    await expect(
      shareAnswered({
        code: "bundle_fingerprint_mismatch",
        error: "substituted recipient identity",
        status: "refused",
      }),
    ).rejects.toThrow(/substituted recipient identity/);
    expect(await shareAnswered({ outcome: "already_so" })).toBe(true);
    await expect(shareAnswered({})).rejects.toThrow(/did not say/);
  });
});
