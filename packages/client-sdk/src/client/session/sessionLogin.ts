import type { ApiClient } from "@tearleads/api-client";
import type { UserDeviceStateCheckpoint } from "@tearleads/crypto";
import { reportKeyingVerificationErrorInCauseChain } from "../../data/shared/securityIncidents";
import {
  commitDeviceAuthenticatedSession,
  commitSignedIn,
  type SessionAuthController,
  type SignInAttempt,
  signInWithInstallKey,
} from "./sessionDeviceSignIn";
import {
  requireUserIdentityAvailable,
  type SessionIdentityAcknowledgments,
} from "./sessionIdentityTrust";
import { sessionLifetime } from "./sessionLifetime";
import { refuseSessionLogin } from "./sessionLoginRefusal";
import { commitSessionRootAcknowledgment } from "./sessionRootAuthority";
import type {
  Session,
  SessionContext,
  SessionDependencies,
} from "./sessionTypes";

export { commitDeviceAuthenticatedSession };

export async function authenticateSession(
  dependencies: SessionDependencies,
  session: SessionAuthController,
  acknowledgments: SessionIdentityAcknowledgments,
  signIn: SignInAttempt,
): Promise<boolean> {
  const attempt = sessionLifetime(session).authentication.start(signIn.renewal);
  try {
    return (
      attempt.current() &&
      (await runAuthentication(
        dependencies,
        session,
        acknowledgments,
        signIn,
        attempt.current,
      ))
    );
  } finally {
    attempt.finish();
  }
}

/**
 * Enrolls this install in the user's device chain on fresh sign-ins. Renewals
 * never enroll (a removed device fails sign-in without falling back to root).
 * The sign-in check login held ended when the context committed, so enrollment
 * gets one for the session it belongs to.
 */
async function enrollAfterSignIn(
  dependencies: SessionDependencies,
  session: Parameters<typeof authenticateSession>[1],
  authentication: {
    readonly token: string;
    readonly userDeviceHead?: UserDeviceStateCheckpoint | undefined;
    readonly userId: string;
  },
  signIn: {
    readonly identitySnapshot: SessionDependencies["identity"]["snapshot"];
    readonly renewal: boolean;
  },
): Promise<void> {
  const { identitySnapshot, renewal } = signIn;
  const { encapsulationKeyPair, rootIdentity, signingKeyPair } =
    identitySnapshot;
  if (!dependencies.enrollDevice) return;
  if (renewal) return;
  const resolvedRootIdentity =
    rootIdentity ??
    (signingKeyPair && encapsulationKeyPair
      ? {
          encapsulationPublicKey: encapsulationKeyPair.publicKey,
          signingPublicKey: signingKeyPair.signingPublicKey,
        }
      : null);
  if (!resolvedRootIdentity) return;
  // Committing the context notified listeners; one of them may already have
  // signed out or replaced this sign-in, which enrollment must not outlive.
  if (
    !session.isAuthenticated ||
    session.authToken !== authentication.token ||
    dependencies.identity.snapshot !== identitySnapshot
  ) {
    return;
  }
  const organizationId = session.organizationId;
  const signedIn = session.captureSignIn();
  try {
    await dependencies.enrollDevice({
      userId: authentication.userId,
      rootIdentity: {
        rootRecoveryPublicKey: resolvedRootIdentity.encapsulationPublicKey,
        rootSigningPublicKey: resolvedRootIdentity.signingPublicKey,
      },
      rootRecoveryKeyPair: encapsulationKeyPair,
      rootSigningKeyPair: signingKeyPair,
      isCurrent: () =>
        signedIn() && dependencies.identity.snapshot === identitySnapshot,
      signInHead: authentication.userDeviceHead,
    });
  } catch (error) {
    // Enrollment never decides a sign-in, whatever an enroller does.
    await reportKeyingVerificationErrorInCauseChain(
      error,
      dependencies.reportSecurityIncident,
      {
        objectId: authentication.userId,
        objectKind: "user",
        operation: "user.devices.enroll",
        organizationId,
      },
    );
    dependencies.logError("Device enrollment failed", error);
  }
}

function resolveSnapshotRootIdentity(
  snapshot: SessionDependencies["identity"]["snapshot"],
): {
  readonly encapsulationPublicKey: Uint8Array;
  readonly signingPublicKey: Uint8Array;
} | null {
  if (snapshot.rootIdentity) return snapshot.rootIdentity;
  if (snapshot.signingKeyPair && snapshot.encapsulationKeyPair) {
    return {
      encapsulationPublicKey: snapshot.encapsulationKeyPair.publicKey,
      signingPublicKey: snapshot.signingKeyPair.signingPublicKey,
    };
  }
  return null;
}

async function prepareLoginIdentity(
  dependencies: SessionDependencies,
  isCurrent: () => boolean,
) {
  if (!resolveSnapshotRootIdentity(dependencies.identity.snapshot)) {
    dependencies.identity.requireSigningKeyPair("login");
  }
  const fingerprint =
    (await dependencies.identity.refreshSigningFingerprint()) ?? null;
  if (!isCurrent() || !fingerprint) return null;
  const identitySnapshot = dependencies.identity.snapshot;
  const rootIdentity = resolveSnapshotRootIdentity(identitySnapshot);
  if (!rootIdentity) return null;
  return { fingerprint, identitySnapshot, rootIdentity };
}

async function runAuthentication(
  dependencies: SessionDependencies,
  session: SessionAuthController,
  acknowledgments: SessionIdentityAcknowledgments,
  signIn: SignInAttempt,
  isCurrent: () => boolean,
): Promise<boolean> {
  const { challengeHex, renewal } = signIn;
  const prepared = await prepareLoginIdentity(dependencies, isCurrent);
  if (!prepared) return false;
  const { fingerprint, identitySnapshot, rootIdentity } = prepared;
  // A refusal below clears the session it is evidence against; a session
  // another login committed meanwhile is not that session and stays.
  const snapshotAtStart = session.snapshot;
  const pinLocalUserIdentity = requireUserIdentityAvailable(
    dependencies.onUserIdentityAvailable,
    "Login",
  );

  dependencies.log(
    challengeHex ? "Authenticating with challenge..." : "Authenticating...",
  );
  const { authentication, deviceKey, removed } = await signInWithInstallKey(
    dependencies,
    session,
    {
      fingerprint,
      isCurrent,
      privateKey: identitySnapshot.signingKeyPair?.signingPrivateKey ?? null,
      signIn,
      snapshotAtStart,
    },
  );
  const identityCurrent = () =>
    isCurrent() && dependencies.identity.snapshot === identitySnapshot;
  if (!identityCurrent()) return false;

  if (!authentication) {
    session.clearAuthentication(renewal, {
      preservePendingInitialSignIn: !renewal && !removed,
      signInRefusal: removed ? "device_removed" : null,
    });
    dependencies.log("Authentication failed");
    return false;
  }

  try {
    acknowledgments.assertMatches(authentication.userId, fingerprint);
    if (renewal && authentication.userId !== snapshotAtStart.userId) {
      session.clearAuthentication(renewal);
      return false;
    }
    await pinLocalUserIdentity(
      authentication.userId,
      {
        encapsulationPublicKey: rootIdentity.encapsulationPublicKey,
        signingKeyFingerprint: fingerprint,
        signingPublicKey: rootIdentity.signingPublicKey,
      },
      () => assertSignInCurrent(identityCurrent),
    );
    if (!identityCurrent()) return false;
    acknowledgments.remember(authentication.userId, fingerprint);
  } catch (error) {
    // This client never uses the issued session, so revoke it rather than
    // leave it valid until expiry.
    await revokeRefusedSession(dependencies.api, authentication.token);
    if (!isCurrent()) return false;
    return refuseSessionLogin(error, authentication.userId, {
      clear: () => session.clearAuthentication(renewal),
      report: dependencies.reportSecurityIncident,
    });
  }
  await commitSessionRootAcknowledgment({
    context: authenticatedSessionContext(session, authentication, renewal),
    onRefused: () => {
      if (session.snapshot === snapshotAtStart)
        session.clearAuthentication(renewal);
    },
    reporter: dependencies.reportSecurityIncident,
    root: authentication,
    session: {
      snapshot: session.snapshot,
      setContext: (context) =>
        commitSignedIn(dependencies, session, context, {
          authentication,
          deviceKey,
          renewal,
          rootFingerprint: fingerprint,
        }),
    },
    signingFingerprint: fingerprint,
  });
  await enrollAfterSignIn(dependencies, session, authentication, {
    identitySnapshot,
    renewal,
  });
  dependencies.log("Authentication successful");
  return true;
}

function authenticatedSessionContext(
  session: Session,
  authentication: NonNullable<
    Awaited<ReturnType<typeof signInWithInstallKey>>["authentication"]
  >,
  renewal: boolean,
): SessionContext {
  // An independently selected organization survives renewal. A selection
  // following the server default follows a change to that default.
  const { organizationId: serverDefault } = authentication;
  const selected = session.organizationId;
  return {
    authToken: authentication.token,
    defaultOrganizationId: serverDefault,
    isAuthenticated: true,
    isRoot: authentication.isRoot,
    organizationId:
      renewal && selected && selected !== session.defaultOrganizationId
        ? selected
        : serverDefault,
    signInRefusal: null,
    ...(authentication.twoFactorDeviceToken
      ? { twoFactorDeviceToken: authentication.twoFactorDeviceToken }
      : {}),
    userId: authentication.userId,
  };
}

async function revokeRefusedSession(api: ApiClient, token: string) {
  try {
    await api.logout(token);
  } catch {
    // Best effort: an unrevoked session still expires on its own.
  }
}

function assertSignInCurrent(isCurrent: () => boolean): void {
  if (!isCurrent()) throw new Error("Sign-in attempt was superseded");
}
