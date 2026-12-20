import { expect, test } from "bun:test";
import { createEngineRuntimeShell } from "@tearleads/client-sdk";
import { prepareForIdentityTransition } from "./identityRuntimeTransition";

test("identity transition clears the full session and prior server events", () => {
  const tearleads = createEngineRuntimeShell();
  tearleads.session.setContext({
    authToken: "token-a",
    containerId: "container-a",
    defaultOrganizationId: "default-org-a",
    isAuthenticated: true,
    // Start from a root session so the transition provably clears the flag.
    isRoot: true,
    localRoot: { containerId: "root-a", signingFingerprint: "identity-a" },
    rootAcknowledgments: [],
    organizationId: "org-a",
    // Identity A's remembered device must not follow the switch.
    twoFactorDeviceToken: "device-a",
    userId: "user-a",
  });
  tearleads.events.push({ id: "event-a" });

  prepareForIdentityTransition(tearleads);

  expect(tearleads.session.snapshot).toEqual({
    authToken: null,
    containerId: null,
    defaultOrganizationId: null,
    isAuthenticated: false,
    isRoot: false,
    localRoot: null,
    rootAcknowledgments: [],
    organizationId: null,
    pendingInitialSignIn: false,
    signInRefusal: null,
    twoFactorDeviceToken: null,
    userId: null,
  });
  expect(tearleads.events.events).toEqual([]);
});
