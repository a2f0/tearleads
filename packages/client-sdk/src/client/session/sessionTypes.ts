import type { UserDeviceDescriptor } from "@tearleads/crypto";
import type {
  AccountDeletionStatus,
  DeleteAccountInput,
  DeleteAccountResult,
} from "./accountDeletion";
import type { SessionRegistrationRefusal } from "./sessionIdentityTrust";

export type { SessionRegistrationRefusal } from "./sessionIdentityTrust";

export interface ClearRemoteSyncStateResult {
  readonly clearedContainerCreateIntentCount: number;
  readonly clearedContainerMoveIntentCount: number;
  readonly clearedDocumentMoveIntentCount: number;
  readonly clearedPrincipalPolicyCount: number;
  readonly clearedSyncCursorCount: number;
  readonly queuedAttachmentUploadCount: number;
  readonly queuedContainerCreateCount: number;
  readonly queuedDocumentUpdateCount: number;
  readonly resetContainerCount: number;
  readonly resetDocumentCount: number;
}

/**
 * `device_removed`: this install's device was removed from the account.
 * `device_unknown`: this install has no device keys for its account, since its
 * data was deleted, its device was removed, or it was never fully added. It
 * holds the root key, so it can add itself again, which only a person may ask
 * for.
 */
export type SessionSignInRefusal = "device_removed" | "device_unknown" | null;

export interface SessionContext {
  /**
   * Fingerprint-bound host restore only; view selections never acknowledge
   * roots. A restored one is not `confirmed`, whatever it says.
   */
  rootAcknowledgments?: SessionSnapshot["rootAcknowledgments"] | undefined;
  authToken?: string | null | undefined;
  /** The folder shown as selected; new documents never take it. */
  containerId?: string | null | undefined;
  /** What the engine answered about the root made on this device. */
  localRoot?: SessionSnapshot["localRoot"] | undefined;
  /** Server-backed personal organization; independent of the active org. */
  defaultOrganizationId?: string | null | undefined;
  isAuthenticated?: boolean | undefined;
  /** Platform-operator flag reported by the server at login. */
  isRoot?: boolean | undefined;
  organizationId?: string | null | undefined;
  /**
   * True only between registration committing a new account and that account's
   * first completed sign-in. Hosts persist it so an interrupted first sign-in
   * can finish on reload without undoing explicit logouts.
   */
  pendingInitialSignIn?: boolean | undefined;
  /** Why this install cannot sign in as it is, when known. */
  signInRefusal?: SessionSignInRefusal | undefined;
  /** The token a remembered device signs in with in place of a code. */
  twoFactorDeviceToken?: string | null | undefined;
  userId?: string | null | undefined;
}

export interface SessionSnapshot {
  /**
   * Roots the engine verified, retained independently of the selected
   * container and bound to (signing fingerprint, user, organization). An entry
   * restored from storage counts only once the engine has `confirmed` it.
   */
  rootAcknowledgments: ReadonlyArray<{
    readonly signingFingerprint: string;
    readonly userId: string;
    readonly organizationId: string;
    readonly rootContainerId: string | null;
    readonly confirmed?: true | undefined;
  }>;
  /**
   * The root made on this device before it belonged to an organization. Null
   * until the engine answered for this user and organization; its
   * `containerId` is null when there is none.
   */
  localRoot: {
    readonly containerId: string | null;
    readonly signingFingerprint: string;
  } | null;
  authToken: string | null;
  /** The folder shown as selected; new documents never take it. */
  containerId: string | null;
  /** Server-backed personal organization; independent of the active org. */
  defaultOrganizationId: string | null;
  isAuthenticated: boolean;
  /** Platform-operator flag reported by the server at login. */
  isRoot: boolean;
  organizationId: string | null;
  /**
   * True after registration committed this account before its first sign-in
   * completed. Cleared on sign-in, explicit logout, refusal, or identity reset.
   */
  pendingInitialSignIn: boolean;
  /** Why this install cannot sign in as it is, or null when clear. */
  signInRefusal: SessionSignInRefusal;
  /**
   * Issued when a sign-in with a typed second factor asked to remember this
   * device. Later sign-ins, silent renewal included, send it instead of a
   * code. It outlives sign-out; hosts persist it with the session.
   */
  twoFactorDeviceToken: string | null;
  userId: string | null;
}

/** A typed second factor for an identity with two-factor turned on. */
export interface SessionTwoFactorCode {
  readonly code: string;
  readonly method: "recovery_code" | "totp";
  /** Asks the server to remember this device for 30 days. */
  readonly rememberDevice: boolean;
}

export type SessionListener = () => void;

export interface SessionRegistrationResult {
  readonly challenge: string;
  readonly containerId: string;
  readonly organizationId: string;
  readonly userId: string;
}

export interface SessionCreateOrganizationResult {
  readonly containerId: string;
  readonly organizationId: string;
}

export interface SessionRecoverOrganizationResult
  extends SessionCreateOrganizationResult {
  readonly reset: ClearRemoteSyncStateResult;
  readonly replacedOrganizationId: string;
}

export interface CreateOrganizationOptions {
  /** Overrides the seeded organization profile name; see registration. */
  readonly organizationProfileName?: string | undefined;
  /** Overrides the seeded self roster-profile nickname; see registration. */
  readonly rosterProfileNickname?: string | undefined;
}

export interface RegisterIdentityOptions {
  /**
   * The Privacy Policy and Terms of Service revision the user agreed to before
   * this registration: `LEGAL_TERMS_VERSION` once they have seen it and
   * agreed. The API registers only the current revision and records it, with
   * the time of registration, on the identity.
   */
  readonly acceptedLegalTermsVersion: string;
  /**
   * Overrides the seeded personal-organization profile name. Optional; when
   * omitted the default personal-org name is used. The demo host passes each
   * pane's peer-labeled org name ("Peer 1's Org").
   */
  readonly organizationProfileName?: string | undefined;
  /**
   * Overrides the seeded self roster-profile nickname. Optional; when omitted
   * the default ("You") is used. The demo host passes each pane's peer-labeled
   * self name ("Peer 1 (You)").
   */
  readonly rosterProfileNickname?: string | undefined;
  /**
   * What this install is (platform and operating system), sealed into its
   * genesis device entry for the user's own devices to read. Omitted or null
   * records nothing. The operating system is trimmed; a descriptor that still
   * cannot be sealed rejects with a RangeError before any request.
   */
  readonly deviceDescriptor?: UserDeviceDescriptor | null | undefined;
}

export interface UserSession {
  readonly createdAt: string;
  /**
   * The device whose key signed this session in, or null when the root
   * identity's key did.
   */
  readonly deviceId: string | null;
  readonly id: string;
  readonly ipAddresses: string[];
  readonly isCurrent: boolean;
  readonly lastActiveAt: string;
  readonly lastActiveIp: string | null;
  readonly signingKeyFingerprint: string;
}

export interface Session {
  readonly authToken: string | null;
  /** The folder shown as selected; new documents never take it. */
  readonly containerId: string | null;
  /**
   * Where new documents and system folders go: a root the engine verified for
   * the selected organization, or the one made on this device. Null until one
   * is known.
   */
  readonly documentContainerId: string | null;
  /** The engine answered that this device has no root to write to yet. */
  readonly needsLocalRoot: boolean;
  /** Server-backed personal organization; independent of the active org. */
  readonly defaultOrganizationId: string | null;
  /**
   * True when the latest sign-in failed because this install's device was
   * removed (locally marked `removed` or rejected as unknown by the server).
   */
  readonly deviceSignInRemoved: boolean;
  /**
   * Replaces a session the server refused, signing out if it cannot be. False
   * when the session was not replaced.
   */
  renewExpired(): Promise<boolean>;
  /**
   * Continues this sign-in with a session that was already `renewed`
   * elsewhere. False when the session no longer holds `replacedToken`.
   */
  adoptRenewal(replacedToken: string, renewed: SessionContext): boolean;
  readonly isAuthenticated: boolean;
  /**
   * Platform-operator flag reported by the server at login. It only decides
   * whether the root console is offered; the API enforces root access itself.
   */
  readonly isRoot: boolean;
  readonly organizationId: string | null;
  /**
   * True after registration committed this account before its first sign-in
   * completed.
   */
  readonly pendingInitialSignIn: boolean;
  readonly snapshot: SessionSnapshot;
  /** Controls server replication without changing network connectivity. */
  readonly syncEnabled: boolean;
  readonly userId: string | null;
  /**
   * Whether `userId` was acknowledged by the server for the active signing
   * identity (a successful login or a fingerprint-bound host restore). A user
   * ID chosen locally through `setUserId` is not, and hosts must not persist
   * it as this identity's account.
   */
  readonly userIdAcknowledged: boolean;
  /** Stable predicate for this sign-in, including after verified renewal. */
  captureSignIn(purpose?: "restore"): () => boolean;
  /**
   * The user this device already binds the current signing key to, an
   * account it registered or signed in to, or null. It reads local state
   * only. {@link Session.registerIdentity} declines a bound key, so its
   * caller signs back in instead of registering.
   */
  boundUserId(): Promise<string | null>;
  bootstrapLocalRootContainer(isCurrent?: () => boolean): Promise<{
    containerId: string;
    created: boolean;
  }>;
  clearRemoteSyncState(
    organizationId: string,
  ): Promise<ClearRemoteSyncStateResult>;
  createOrganization(
    options?: CreateOrganizationOptions,
  ): Promise<SessionCreateOrganizationResult | null>;
  destroySession(sessionId: string): Promise<boolean>;
  deleteAccount(input?: DeleteAccountInput): Promise<DeleteAccountResult>;
  getAccountDeletionStatus(): Promise<AccountDeletionStatus>;
  listSessions(): Promise<UserSession[]>;
  /**
   * Signs in. An identity with two-factor turned on needs `twoFactor`, or a
   * remembered device's token; without either it throws
   * `TwoFactorLoginError` with code `two_factor_required`.
   */
  login(
    challengeHex?: string | undefined,
    twoFactor?: SessionTwoFactorCode | undefined,
  ): Promise<boolean>;
  logout(): void;
  /** Runs host cleanup only after this invocation clears its own local session. */
  logoutRemote(
    onLocalLogout?: (current: () => boolean) => void | Promise<void>,
  ): Promise<boolean>;
  registerIdentity(
    options: RegisterIdentityOptions,
  ): Promise<SessionRegistrationResult | SessionRegistrationRefusal | null>;
  recoverPurgedOrganization(
    organizationId: string,
    options?: CreateOrganizationOptions,
  ): Promise<SessionRecoverOrganizationResult | null>;
  setAuthToken(authToken: string | null): void;
  setContainerId(containerId: string | null): void;
  /** A host restore supplying both isAuthenticated and its token begins a
   * sign-in. Partial view updates preserve it. User acknowledgments must match. */
  setContext(context: SessionContext): void;
  setOrganizationId(organizationId: string | null): void;
  setSyncEnabled(enabled: boolean): void;
  setUserId(userId: string | null): void;
  subscribe(listener: SessionListener): () => void;
}
