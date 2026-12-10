import type { ApiClient } from "@tearleads/api-client";
import type {
  EncapsulationKeyPair,
  SigningKeyPair,
  UserDeviceChainProgress,
  UserDeviceDescriptor,
  UserDeviceStateCheckpoint,
} from "@tearleads/crypto";
import type { DocumentProjectorRegistryInput } from "../../data/documents/documentKinds";
import type { SecurityIncidentReporter } from "../../data/shared/securityIncidents";
import type { ProvisionedSystemContainerSpec } from "../../workflows/registration";
import type { ProvisionedStatePrimer } from "../../workflows/registration/provisionedStatePrimer";
import type { ClearRemoteSyncStateResult } from "../../workflows/sync";
import type { Identity } from "../identity";
import type { Database } from "../runtime/database";
import type {
  BoundUserIdLookup,
  SessionRegistrationRefusal,
  UserIdentityAvailable,
} from "./sessionIdentityTrust";

export type { SessionRegistrationRefusal } from "./sessionIdentityTrust";

export type DeviceEnroller = (input: {
  readonly userId: string;
  readonly rootIdentity: {
    readonly rootRecoveryPublicKey: Uint8Array;
    readonly rootSigningPublicKey: Uint8Array;
  };
  readonly rootSigningKeyPair?: SigningKeyPair | null | undefined;
  readonly rootRecoveryKeyPair?: EncapsulationKeyPair | null | undefined;
  readonly isCurrent: () => boolean;
  /** The chain head the sign-in's response reported, when it reported one. */
  readonly signInHead?: UserDeviceStateCheckpoint | undefined;
}) => Promise<void>;

export type DeviceSignInKeyResolution =
  | { readonly status: "enrolled"; readonly key: InstallDeviceKey }
  | { readonly status: "not_enrolled" }
  | { readonly status: "removed" }
  | { readonly status: "unavailable" };

/**
 * The key an enrolled install signs in with: its own device key (#3503),
 * `not_enrolled` when this install has a ready local store and has not yet
 * enrolled for the identity's user, `removed` when a prior enrollment was
 * removed from the chain, or `unavailable` when the local store or trust
 * domain is not ready (sign-in must fail closed without falling back to root).
 */
export type DeviceSignInKeyLookup = (
  rootSigningFingerprint: string,
) => Promise<DeviceSignInKeyResolution>;

/** This install's device signing key, and the name it signs artifacts under. */
export interface InstallDeviceKey {
  /**
   * `device:<deviceId>:<stateHash>`, citing the chain state this install
   * last verified, in which the device is active.
   */
  readonly deviceName: string;
  readonly fingerprint: string;
  readonly privateKey: Uint8Array;
  readonly publicKey?: Uint8Array | undefined;
}

export interface SessionDependencies {
  identityTrustDomain: string | null;
  api: ApiClient;
  database: Database;
  documentProjectors?: DocumentProjectorRegistryInput | undefined;
  identity: Identity;
  log: (message: string) => void;
  logError: (message: string | Error, cause?: unknown) => void;
  /** The user this device's trust store already binds a signing key to. */
  boundUserIdForSigningKey?: BoundUserIdLookup | undefined;
  onUserDeviceChainSeeded?:
    | ((input: {
        readonly encapsulationKeyFingerprint: string;
        readonly encapsulationPublicKey: Uint8Array;
        readonly progress: UserDeviceChainProgress;
        readonly signingFingerprint: string;
        readonly signingPublicKey: Uint8Array;
        readonly userId: string;
      }) => void)
    | undefined;
  onUserIdentityAvailable?: UserIdentityAvailable | undefined;
  /** Rotates cached per-scope stores after a remote sync reset commits. */
  onRemoteSyncReset?: (() => void) | undefined;
  /**
   * Enrolls this install in the user's device chain after a sign-in. It never
   * fails the sign-in; absent in bare test harnesses.
   */
  enrollDevice?: DeviceEnroller | undefined;
  /** This install's device sign-in key; absent in bare test harnesses. */
  deviceSignInKey?: DeviceSignInKeyLookup | undefined;
  /**
   * Told the key each committed sign-in used, for signing the install's
   * artifacts in the session that sign-in opened.
   */
  deviceKeys?:
    | {
        adopt(
          key: InstallDeviceKey | null,
          session: { authToken: string; rootFingerprint: string },
        ): void;
        adoptUserEncryptionKeys?(
          keys: readonly Uint8Array[],
          scope: {
            readonly databaseId: string | null;
            readonly rootFingerprint: string | null;
            readonly userId: string | null;
          },
        ): void;
      }
    | undefined;
  /** Seeds what a new organization's committed bootstrap already proves. */
  primeProvisionedState?: ProvisionedStatePrimer | undefined;
  /** App-owned system containers provisioned with each new organization. */
  provisionedSystemContainers?:
    | ReadonlyArray<ProvisionedSystemContainerSpec>
    | undefined;
  /**
   * Records a refused login (a different account than acknowledged) or a
   * refused root acknowledgement; absent in bare test harnesses.
   */
  reportSecurityIncident?: SecurityIncidentReporter | undefined;
}

export type SessionSignInRefusal = "device_removed" | null;

export interface SessionContext {
  /** Fingerprint-bound host restore only; view selections never acknowledge roots. */
  rootAcknowledgments?: SessionSnapshot["rootAcknowledgments"] | undefined;
  authToken?: string | null | undefined;
  containerId?: string | null | undefined;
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
  /** Reason the latest sign-in attempt was refused, when known. */
  signInRefusal?: SessionSignInRefusal | undefined;
  /** The token a remembered device signs in with in place of a code. */
  twoFactorDeviceToken?: string | null | undefined;
  userId?: string | null | undefined;
}

export interface SessionSnapshot {
  /**
   * Server acknowledgements retained independently of the selected container.
   * Bound to (signing fingerprint, user, organization): once acknowledged, an
   * organization's root id may only be re-acknowledged or reported purged.
   */
  rootAcknowledgments: ReadonlyArray<{
    readonly signingFingerprint: string;
    readonly userId: string;
    readonly organizationId: string;
    readonly rootContainerId: string | null;
  }>;
  authToken: string | null;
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
  /** Reason the latest sign-in attempt was refused, or null when clear. */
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
  readonly containerId: string | null;
  /** Server-backed personal organization; independent of the active org. */
  readonly defaultOrganizationId: string | null;
  /**
   * True when the latest sign-in failed because this install's device was
   * removed (locally marked `removed` or rejected as unknown by the server).
   */
  readonly deviceSignInRemoved: boolean;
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
  completeNativeSubscriptionRestoreOrganization(
    organizationId: string,
  ): Promise<boolean>;
  destroySession(sessionId: string): Promise<boolean>;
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
  prepareNativeSubscriptionRestoreOrganization(
    options?: CreateOrganizationOptions,
  ): Promise<SessionCreateOrganizationResult | null>;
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
