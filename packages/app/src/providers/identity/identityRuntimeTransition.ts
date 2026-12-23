import type { Tearleads } from "@tearleads/client-sdk";

/** Forgets everything that the session holds about the identity that it was for. */
export function resetSessionOfIdentity(tearleads: Tearleads): void {
  tearleads.session.setContext({
    authToken: null,
    containerId: null,
    defaultOrganizationId: null,
    isAuthenticated: false,
    isRoot: false,
    localRoot: null,
    organizationId: null,
    pendingInitialSignIn: false,
    // The next identity's device was not removed.
    signInRefusal: null,
    // The remembered device was for the old identity's account.
    twoFactorDeviceToken: null,
    userId: null,
  });
}

/** Stop identity-scoped work and detach the old session before changing keys. */
export function prepareForIdentityTransition(tearleads: Tearleads): void {
  tearleads.dispose();
  tearleads.events.clear();
  resetSessionOfIdentity(tearleads);
}
