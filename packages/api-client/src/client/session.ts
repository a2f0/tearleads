import { bytesToBase64 } from "@tearleads/encoding";
import {
  challengeOperation,
  deleteAccountOperation,
  destroySessionOperation,
  getAccountDeletionStatusOperation,
  getHealthOperation,
  listSessionsOperation,
  logoutOperation,
  registerOperation,
  webSocketTicketOperation,
} from "@tearleads/validators/operation";
import type {
  DeleteAccountRequest,
  RegistrationRequest,
} from "@tearleads/validators/request";
import type {
  AccountDeletionStatusResponse,
  ChallengeResponse,
  DeleteAccountResponse,
} from "@tearleads/validators/response";
import type { ApiNetworkError } from "../networkFailure";
import { bindPrototypeMethods } from "../requestInternals";
import {
  destroySession as authDestroySession,
  listSessions as authListSessions,
  logout as authLogout,
} from "../routes/auth/session";
import type { SessionBoundary } from "../sessionRenewal";
import type { HttpMethod, RequestResult } from "../types";
import type { ApiClientContext } from "./apiClientContext";

type ExpiredHandler = () => boolean | Promise<boolean>;
type PaymentRequiredHandler = (organizationId: string | null) => void;

/** Connection hooks, the session token, registration, and sessions. */
export class SessionArea {
  constructor(private readonly context: ApiClientContext) {
    bindPrototypeMethods(this, SessionArea.prototype);
  }

  setOnError(handler: ((message: string) => void) | null): void {
    this.context.runtime.setOnError(handler);
  }

  setOnNetworkError(handler: (() => void) | null): void {
    this.context.runtime.setOnNetworkError(handler);
  }

  setOnNetworkSuccess(handler: (() => void) | null): void {
    this.context.runtime.setOnNetworkSuccess(handler);
  }

  /** Every fetch that threw without a response, except plain cancellations. */
  setOnNetworkFailure(handler: ((e: ApiNetworkError) => void) | null): void {
    this.context.runtime.setOnNetworkFailure(handler);
  }

  setOnApiVersion(handler: ((version: number) => void) | null): void {
    this.context.runtime.setOnApiVersion(handler);
  }

  setOnSessionExpired(handler: ExpiredHandler | null): void {
    this.context.runtime.setOnSessionExpired(handler);
  }

  setOnPaymentRequired(handler: PaymentRequiredHandler | null): void {
    this.context.runtime.setOnPaymentRequired(handler);
  }

  setAuthToken(
    token: string | null,
    options?: {
      boundary?: SessionBoundary | undefined;
      /** The caller verified that `token` continues the current sign-in. */
      renewed?: boolean | undefined;
    },
  ): void {
    const boundary =
      options?.boundary ??
      (token === null && this.getAuthToken() !== null
        ? "replacement"
        : undefined);
    if (this.context.runtime.setAuthToken(token, boundary, options?.renewed)) {
      this.context.clearAuthScopedCaches();
    }
  }

  getAuthToken(): string | null {
    return this.context.runtime.getAuthToken();
  }

  getAuthOrigin(): string {
    return this.context.authOrigin();
  }

  getRequestFailure(input: { method: HttpMethod; path: string }) {
    return this.context.runtime.getRequestFailure(input);
  }

  requestAuthChallengeResult(
    fingerprint: string,
  ): Promise<RequestResult<ChallengeResponse>> {
    return this.context.transport.requestResult(
      challengeOperation,
      { body: { fingerprint }, params: {} },
      { retryOnSessionExpired: false },
    );
  }

  /** A single-use ticket for one server-events upgrade. */
  async requestWebSocketTicket(): Promise<string | null> {
    const response = await this.context.transport.request(
      webSocketTicketOperation,
      { params: {} },
    );
    return response?.ticket ?? null;
  }

  getHealth() {
    return this.context.transport.request(getHealthOperation, { params: {} });
  }

  registerUser(
    userId: string,
    organizationId: string,
    rootContainerId: string,
    signingPublicKey: Uint8Array,
    encapsulationPublicKey: Uint8Array,
    initialAdminGroup: RegistrationRequest["initialAdminGroup"],
    initialMemberGroup: RegistrationRequest["initialMemberGroup"],
    initialOrganizationPolicy: RegistrationRequest["initialOrganizationPolicy"],
    initialRootContainer: RegistrationRequest["initialRootContainer"],
    initialRootMetadataDocument: RegistrationRequest["initialRootMetadataDocument"],
    initialRosterProfileContainer: RegistrationRequest["initialRosterProfileContainer"],
    initialRosterProfileDocument: RegistrationRequest["initialRosterProfileDocument"],
    initialOrganizationMetadataContainer: RegistrationRequest["initialOrganizationMetadataContainer"],
    initialOrganizationProfileDocument: RegistrationRequest["initialOrganizationProfileDocument"],
    initialSystemContainers: RegistrationRequest["initialSystemContainers"],
    acceptedLegalTermsVersion: RegistrationRequest["acceptedLegalTermsVersion"],
    initialUserDeviceState: RegistrationRequest["initialUserDeviceState"],
    rootIdentityPop: RegistrationRequest["rootIdentityPop"],
  ) {
    return this.context.transport.request(registerOperation, {
      body: {
        acceptedLegalTermsVersion,
        userId,
        organizationId,
        rootContainerId,
        signingPublicKey: bytesToBase64(signingPublicKey),
        encapsulationPublicKey: bytesToBase64(encapsulationPublicKey),
        initialUserDeviceState,
        rootIdentityPop,
        initialAdminGroup,
        initialMemberGroup,
        initialOrganizationPolicy,
        initialRootContainer,
        initialRootMetadataDocument,
        initialRosterProfileContainer,
        initialRosterProfileDocument,
        initialOrganizationMetadataContainer,
        initialOrganizationProfileDocument,
        initialSystemContainers,
      },
      params: {},
    });
  }

  listSessions() {
    return this.context.send(
      authListSessions,
      authListSessions.path,
      listSessionsOperation,
    );
  }

  destroySession(sessionId: string) {
    return this.context.send(
      authDestroySession,
      authDestroySession.path(sessionId),
      destroySessionOperation,
    );
  }

  /** Revokes the current session, or the one `authToken` names. */
  logout(authToken?: string) {
    return this.context.send(
      authLogout,
      authLogout.path,
      logoutOperation,
      undefined,
      {
        retryOnSessionExpired: false,
        ...(authToken
          ? { headers: { Authorization: `Bearer ${authToken}` } }
          : {}),
      },
    );
  }

  getAccountDeletionStatusResult(): Promise<
    RequestResult<AccountDeletionStatusResponse>
  > {
    return this.context.transport.requestResult(
      getAccountDeletionStatusOperation,
      { params: {} },
    );
  }

  getAccountDeletionStatus(): Promise<AccountDeletionStatusResponse | null> {
    return this.context.transport.request(getAccountDeletionStatusOperation, {
      params: {},
    });
  }

  deleteAccountResult(
    input: DeleteAccountRequest = {},
  ): Promise<RequestResult<DeleteAccountResponse>> {
    return this.context.transport.requestResult(deleteAccountOperation, {
      body: input,
      params: {},
    });
  }

  deleteAccount(
    input: DeleteAccountRequest = {},
  ): Promise<DeleteAccountResponse | null> {
    return this.context.transport.request(deleteAccountOperation, {
      body: input,
      params: {},
    });
  }
}
