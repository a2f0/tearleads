import { describe, expect, test } from "bun:test";
import { UnverifiedUserIdentityError } from "@tearleads/client-sdk";
import {
  createAuthorRuntime,
  createShareWorkflowHarness,
  shareWithBob,
} from "../../../test/helpers/engine/engineContainerShareWorkflowTestHarness";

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
          accessLevel: "write",
          author: {
            organizationId: "org-1",
            signerDeviceId: "laptop-1",
            signerUserId: "user-alice",
            useEnrolledDeviceSigner: true,
          },
          containerId: "folder-1",
          operation: "share",
          subjectId: "user-bob",
        },
        method: "remoteContainerMutation",
      },
    ]);
  });

  // Live sync goes on with these keys, and it is for the organization that the user is in.
  test("shareWithUser first opens the root identity and gives the engine the keys that it lacks, for the open organization", async () => {
    const { runtime, signingFingerprint } =
      await createAuthorRuntime("user-alice");
    const harness = createShareWorkflowHarness({
      onWorkflow: () => ({ data: { ack: {} }, ok: true }),
    });
    await shareWithBob(harness.client, {
      ...runtime,
      auth: { ...runtime.auth, organizationId: "org-open" },
    });
    const [first, second, third] = harness.commands.filter(
      ({ method }) => method !== "getDeviceEnrollment",
    );
    expect(first).toMatchObject({ method: "openIdentity" });
    expect(second).toMatchObject({
      credentials: {
        author: {
          organizationId: "org-open",
          rootSigningKeyFingerprint: signingFingerprint,
          useOpenRootIdentity: true,
        },
        onlyIfMissing: true,
      },
      method: "syncInstallCredentials",
    });
    expect(second).not.toHaveProperty(
      "credentials.author.signerSecretKeyBase64",
    );
    expect(third).toMatchObject({
      input: {
        author: {
          organizationId: "org-1",
          rootSigningKeyFingerprint: signingFingerprint,
          useOpenRootIdentity: true,
        },
      },
      method: "remoteContainerMutation",
    });
    expect(third).not.toHaveProperty("input.author.signerSecretKeyBase64");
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
