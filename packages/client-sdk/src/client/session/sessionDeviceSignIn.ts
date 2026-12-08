import {
  type ApiClient,
  type LoginSecondFactor,
  TwoFactorLoginError,
} from "@tearleads/api-client";
import {
  challengeOperation,
  verifyOperation,
} from "@tearleads/validators/operation";
import type { SessionIdentityAcknowledgments } from "./sessionIdentityTrust";
import { sessionLifetime } from "./sessionLifetime";
import { authenticateUnlessRefused } from "./sessionLoginRefusal";
import { commitSessionRootAcknowledgment } from "./sessionRootAuthority";
import type {
  DeviceSignInKeyResolution,
  InstallDeviceKey,
  Session,
  SessionContext,
  SessionDependencies,
  SessionSignInRefusal,
  SessionTwoFactorCode,
} from "./sessionTypes";

/** One sign-in: a fresh login, or the silent renewal of an expired session. */
export interface SignInAttempt {
  readonly challengeHex?: string | undefined;
  readonly renewal: boolean;
  /** A typed second factor; renewal never has one. */
  readonly twoFactor?: SessionTwoFactorCode | undefined;
}

export interface ClearAuthenticationOptions {
  /**
   * Preserves `pendingInitialSignIn` after a transient or aborted non-renewal
   * initial sign-in failure so the next launch can still complete sign-in.
   */
  readonly preservePendingInitialSignIn?: boolean | undefined;
  readonly signInRefusal?: SessionSignInRefusal | undefined;
}

export type SessionAuthController = Session & {
  commitContext(
    context: SessionContext,
    kind: "renewal" | "boundary",
    verifiedTicket: string,
  ): void;
  clearAuthentication(
    renewal: boolean,
    options?: ClearAuthenticationOptions,
  ): void;
};

/**
 * Commits a sign-in's session, and with it the key the install signs its
 * artifacts with in that session: the device key that signed in, or none.
 * Nothing adopts a key for a sign-in that was superseded or refused.
 */
export function commitSignedIn(
  dependencies: SessionDependencies,
  session: SessionAuthController,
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

export async function commitDeviceAuthenticatedSession(
  dependencies: SessionDependencies,
  session: SessionAuthController,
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
  const attempt = sessionLifetime(session).authentication.start(false);
  try {
    if (!attempt.current()) {
      throw new Error("Device sign-in attempt was superseded");
    }
    acknowledgments.remember(authentication.userId, rootFingerprint);
    await commitSessionRootAcknowledgment({
      context: {
        authToken: authentication.token,
        defaultOrganizationId: authentication.organizationId,
        isAuthenticated: true,
        isRoot: authentication.isRoot,
        organizationId: authentication.organizationId,
        signInRefusal: null,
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
  } finally {
    attempt.finish();
  }
}

/** A typed code wins; otherwise a remembered device's token, if any. */
function loginSecondFactor(
  signIn: SignInAttempt,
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

/**
 * Sends the sign-in. A refusal that ends the session (a suspension, or a
 * second factor silent renewal cannot give) clears the session it started
 * from, unless another sign-in replaced that session meanwhile.
 */
function requestSignIn(
  api: ApiClient,
  session: SessionAuthController,
  input: {
    readonly fingerprint: string;
    readonly isCurrent: () => boolean;
    readonly privateKey: Uint8Array;
    readonly signIn: SignInAttempt;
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

function isDeviceKeyRejectedAsRemoved(api: ApiClient): boolean {
  const challengeFailure = api.getRequestFailure(challengeOperation);
  if (challengeFailure) return challengeFailure.status === 404;
  return api.getRequestFailure(verifyOperation)?.status === 404;
}

async function resolveDeviceSignInKey(
  dependencies: SessionDependencies,
  fingerprint: string,
  hasRegistrationChallenge: boolean,
): Promise<DeviceSignInKeyResolution | "lookup_failed"> {
  if (hasRegistrationChallenge || !dependencies.deviceSignInKey) {
    return { status: "not_enrolled" };
  }
  try {
    return await dependencies.deviceSignInKey(fingerprint);
  } catch (error) {
    // Fail closed: never silently downgrade to the root key if the local
    // enrollment record cannot be read.
    dependencies.logError("Device sign-in key unavailable", error);
    return "lookup_failed";
  }
}

/**
 * Signs in with this install's device key when it is enrolled, and with the
 * root key in `root` only when this install has not yet enrolled (or is
 * answering a registration challenge).
 *
 * A removed enrollment, a failed enrollment lookup, or a server-rejected
 * device key NEVER silently falls back to the root key (#3580): once a device
 * has been enrolled and removed, it loses sign-in access until explicitly
 * recovered with the recovery phrase or re-paired.
 */
export async function signInWithInstallKey(
  dependencies: SessionDependencies,
  session: SessionAuthController,
  root: Omit<Parameters<typeof requestSignIn>[2], "privateKey"> & {
    readonly privateKey: Uint8Array | null;
  },
) {
  const resolution = await resolveDeviceSignInKey(
    dependencies,
    root.fingerprint,
    Boolean(root.signIn.challengeHex),
  );
  if (!root.isCurrent()) {
    return { authentication: null, deviceKey: null, removed: false };
  }
  if (resolution === "lookup_failed" || resolution.status === "unavailable") {
    return { authentication: null, deviceKey: null, removed: false };
  }
  if (resolution.status === "removed") {
    return { authentication: null, deviceKey: null, removed: true };
  }
  if (resolution.status === "not_enrolled") {
    if (!root.privateKey) {
      return { authentication: null, deviceKey: null, removed: false };
    }
    return {
      authentication: await requestSignIn(dependencies.api, session, {
        ...root,
        privateKey: root.privateKey,
      }),
      deviceKey: null,
      removed: false,
    };
  }
  const signedIn = await requestSignIn(dependencies.api, session, {
    ...root,
    ...resolution.key,
  });
  return {
    authentication: signedIn,
    deviceKey: signedIn ? resolution.key : null,
    removed:
      signedIn === null && isDeviceKeyRejectedAsRemoved(dependencies.api),
  };
}
