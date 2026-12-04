import {
  type ApiClient,
  type LoginSecondFactor,
  TwoFactorLoginError,
} from "@tearleads/api-client";
import {
  requireUserIdentityAvailable,
  type SessionIdentityAcknowledgments,
} from "./sessionIdentityTrust";
import { sessionLifetime } from "./sessionLifetime";
import {
  authenticateUnlessRefused,
  refuseSessionLogin,
} from "./sessionLoginRefusal";
import { commitSessionRootAcknowledgment } from "./sessionRootAuthority";
import type {
  InstallDeviceKey,
  Session,
  SessionContext,
  SessionDependencies,
  SessionTwoFactorCode,
} from "./sessionTypes";

/** One sign-in: a fresh login, or the silent renewal of an expired session. */
interface SignIn {
  readonly challengeHex?: string | undefined;
  readonly renewal: boolean;
  /** A typed second factor; renewal never has one. */
  readonly twoFactor?: SessionTwoFactorCode | undefined;
}

export async function commitDeviceAuthenticatedSession(
  dependencies: SessionDependencies,
  session: Parameters<typeof authenticateSession>[1],
  acknowledgments: SessionIdentityAcknowledgments,
  input: {
    readonly authentication: {
      readonly isRoot: boolean;
      readonly organizationId: string;
      readonly rootContainerId: string | null;
      readonly token: string;
      readonly twoFactorDeviceToken?: string | undefined;
      readonly userId: string;
      readonly wsTicket: string;
    };
    readonly deviceKey: InstallDeviceKey;
    readonly rootFingerprint: string;
  },
): Promise<void> {
  const { authentication, deviceKey, rootFingerprint } = input;
  acknowledgments.remember(authentication.userId, rootFingerprint);
  await commitSessionRootAcknowledgment({
    context: {
      authToken: authentication.token,
      defaultOrganizationId: authentication.organizationId,
      isAuthenticated: true,
      isRoot: authentication.isRoot,
      organizationId: authentication.organizationId,
      ...(authentication.twoFactorDeviceToken
        ? { twoFactorDeviceToken: authentication.twoFactorDeviceToken }
        : {}),
      userId: authentication.userId,
    },
    onRefused: () => {
      session.clearAuthentication(false);
    },
    reporter: dependencies.reportSecurityIncident,
    root: authentication,
    session: {
      setContext: (context) =>
        commitSignedIn(dependencies, session, context, {
          authentication,
          deviceKey,
          renewal: false,
          rootFingerprint,
        }),
      snapshot: session.snapshot,
    },
    signingFingerprint: rootFingerprint,
  });
}

export async function authenticateSession(
  dependencies: SessionDependencies,
  session: Session & {
    commitContext(
      context: SessionContext,
      kind: "renewal" | "boundary",
      verifiedTicket: string,
    ): void;
    clearAuthentication(renewal: boolean): void;
  },
  acknowledgments: SessionIdentityAcknowledgments,
  signIn: SignIn,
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

/** A typed code wins; otherwise a remembered device's token, if any. */
function loginSecondFactor(
  signIn: SignIn,
  deviceToken: string | null,
): LoginSecondFactor {
  if (signIn.twoFactor) return { twoFactor: { ...signIn.twoFactor } };
  return deviceToken ? { twoFactorDeviceToken: deviceToken } : {};
}

/** The server no longer honors this device's token; stop sending it. */
function forgetRefusedDeviceToken(
  session: Session,
  sent: LoginSecondFactor,
  error: unknown,
): void {
  if (
    sent.twoFactorDeviceToken &&
    error instanceof TwoFactorLoginError &&
    error.code === "two_factor_required" &&
    session.snapshot.twoFactorDeviceToken === sent.twoFactorDeviceToken
  )
    session.setContext({ twoFactorDeviceToken: null });
}

/**
 * Sends the sign-in. A refusal that ends the session (a suspension, or a
 * second factor silent renewal cannot give) clears the session it started
 * from, unless another sign-in replaced that session meanwhile.
 */
function requestSignIn(
  api: ApiClient,
  session: Parameters<typeof authenticateSession>[1],
  input: {
    readonly fingerprint: string;
    readonly isCurrent: () => boolean;
    readonly privateKey: Uint8Array;
    readonly signIn: SignIn;
    readonly snapshotAtStart: Session["snapshot"];
  },
) {
  const { isCurrent, signIn, snapshotAtStart } = input;
  const secondFactor = loginSecondFactor(
    signIn,
    snapshotAtStart.twoFactorDeviceToken,
  );
  return authenticate(
    api,
    { fingerprint: input.fingerprint, privateKey: input.privateKey },
    { challengeHex: signIn.challengeHex, secondFactor },
    (error) => {
      if (!isCurrent()) return;
      forgetRefusedDeviceToken(session, secondFactor, error);
      if (session.authToken === snapshotAtStart.authToken)
        session.clearAuthentication(signIn.renewal);
    },
  );
}

/**
 * Signs in with this install's device key when it is enrolled, and otherwise
 * with the root key in `root` (when this install still holds one). A challenge
 * handed to the sign-in was issued to the root key at registration, so it is
 * answered with that key.
 *
 * A rejected device key does NOT silently fall back to the root key (#3580):
 * once a device has been enrolled and removed, it loses sign-in access until
 * explicitly recovered with the recovery phrase or re-paired.
 */
async function signInWithInstallKey(
  dependencies: SessionDependencies,
  session: Parameters<typeof authenticateSession>[1],
  root: Omit<Parameters<typeof requestSignIn>[2], "privateKey"> & {
    readonly privateKey: Uint8Array | null;
  },
) {
  const deviceKey = root.signIn.challengeHex
    ? null
    : await dependencies
        .deviceSignInKey?.(root.fingerprint)
        .catch((error: unknown) => {
          dependencies.logError("Device sign-in key unavailable", error);
          return null;
        });
  // A newer sign-in replaced this one while the key was read.
  if (!root.isCurrent()) {
    return { authentication: null, deviceKey: null };
  }
  if (!deviceKey) {
    if (!root.privateKey) {
      return { authentication: null, deviceKey: null };
    }
    return {
      authentication: await requestSignIn(dependencies.api, session, {
        ...root,
        privateKey: root.privateKey,
      }),
      deviceKey: null,
    };
  }
  const signedIn = await requestSignIn(dependencies.api, session, {
    ...root,
    ...deviceKey,
  });
  return {
    authentication: signedIn,
    deviceKey: signedIn ? deviceKey : null,
  };
}

/**
 * Commits a sign-in's session, and with it the key the install signs its
 * artifacts with in that session: the device key that signed in, or none.
 * Nothing adopts a key for a sign-in that was superseded or refused.
 */
function commitSignedIn(
  dependencies: SessionDependencies,
  session: Parameters<typeof authenticateSession>[1],
  context: SessionContext,
  signedIn: {
    readonly authentication: { token: string; wsTicket: string };
    readonly deviceKey: InstallDeviceKey | null;
    readonly renewal: boolean;
    readonly rootFingerprint: string;
  },
): void {
  const { authentication, deviceKey, renewal } = signedIn;
  dependencies.deviceKeys?.adopt(deviceKey, {
    authToken: authentication.token,
    rootFingerprint: signedIn.rootFingerprint,
  });
  session.commitContext(
    context,
    renewal ? "renewal" : "boundary",
    authentication.wsTicket,
  );
}

/**
 * Enrolls this install in the user's device chain. A renewal keeps the
 * enrollment of the sign-in it renews, unless its device key was refused,
 * which the caller reports as not a renewal: a removed install finds its
 * removal there and stops offering the key. The sign-in check login held ended when
 * the context committed, so enrollment gets one for the session it belongs to.
 */
async function enrollAfterSignIn(
  dependencies: SessionDependencies,
  session: Parameters<typeof authenticateSession>[1],
  authentication: { readonly token: string; readonly userId: string },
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
    });
  } catch (error) {
    // Enrollment never decides a sign-in, whatever an enroller does.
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
  session: Parameters<typeof authenticateSession>[1],
  acknowledgments: SessionIdentityAcknowledgments,
  signIn: SignIn,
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
  const { authentication, deviceKey } = await signInWithInstallKey(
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
    session.clearAuthentication(renewal);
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
  authentication: NonNullable<Awaited<ReturnType<typeof authenticate>>>,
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

function authenticate(
  api: ApiClient,
  key: { readonly fingerprint: string; readonly privateKey: Uint8Array },
  request: {
    readonly challengeHex: string | undefined;
    readonly secondFactor: LoginSecondFactor;
  },
  clear: (error: unknown) => void,
) {
  const { fingerprint, privateKey } = key;
  const { challengeHex, secondFactor } = request;
  return authenticateUnlessRefused(
    () =>
      challengeHex
        ? api.authenticateWithChallenge(
            fingerprint,
            privateKey,
            challengeHex,
            secondFactor,
          )
        : api.authenticate(fingerprint, privateKey, secondFactor),
    clear,
  );
}
