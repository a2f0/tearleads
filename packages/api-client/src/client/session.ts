import { sign } from "@tearleads/crypto";
import { bytesToBase64 } from "@tearleads/encoding";
import {
  challengeOperation,
  destroySessionOperation,
  getHealthOperation,
  listSessionsOperation,
  logoutOperation,
  registerOperation,
  verifyOperation,
} from "@tearleads/validators/operation";
import type { RegistrationRequest } from "@tearleads/validators/request";
import type {
  ChallengeResponse,
  VerifySuccessResponse,
} from "@tearleads/validators/response";
import { verifiedLogin } from "../accountSuspension";
import type { ApiNetworkError } from "../networkFailure";
import { bindPrototypeMethods } from "../requestInternals";
import {
  destroySession as authDestroySession,
  listSessions as authListSessions,
  logout as authLogout,
} from "../routes/auth/session";
import type { SessionBoundary } from "../sessionRenewal";
import type { LoginSecondFactor } from "../twoFactorLogin";
import type { HttpMethod, RequestResult } from "../types";
import type { VerifiedManifestCitations } from "../verifiedManifestCitations";
import { WebSocketTickets } from "../webSocketTickets";
import type { ApiClientContext } from "./apiClientContext";
import type { ApiClientSelf } from "./apiClientSelf";

type ExpiredHandler = () => boolean | Promise<boolean>;
type PaymentRequiredHandler = (organizationId: string | null) => void;

/** Connection hooks, the session token, registration, and login. */
export class SessionArea {
  private readonly webSocketTickets: WebSocketTickets;

  constructor(
    private readonly context: ApiClientContext,
    private readonly self: Pick<
      ApiClientSelf,
      "authenticateWithChallenge" | "getAuthToken"
    >,
  ) {
    bindPrototypeMethods(this, SessionArea.prototype);
    this.webSocketTickets = new WebSocketTickets(context.transport, () =>
      self.getAuthToken(),
    );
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

  /** Verified bundles to cite on projection reads, scoped by their owner. */
  setVerifiedManifestCitations(source: VerifiedManifestCitations | null): void {
    this.context.verifiedManifestCitations = source;
  }

  setAuthToken(
    token: string | null,
    options?: {
      boundary?: SessionBoundary | undefined;
      /** The caller verified that `token` continues the current sign-in. */
      renewed?: boolean | undefined;
      verifiedTicket?: string | undefined;
    },
  ): void {
    const boundary =
      options?.boundary ??
      (token === null && this.getAuthToken() !== null
        ? "replacement"
        : undefined);
    if (boundary)
      this.webSocketTickets.retainVerifiedTicket(options?.verifiedTicket);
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

  requestWebSocketTicket(): Promise<string | null> {
    return this.webSocketTickets.next();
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

  async authenticate(
    fingerprint: string,
    secretKey: Uint8Array,
    secondFactor?: LoginSecondFactor,
  ) {
    const session = this.context.runtime.responseRequest.sessionSignal?.();
    const challenge = await this.context.transport.request(
      challengeOperation,
      { body: { fingerprint }, params: {} },
      { retryOnSessionExpired: false },
    );
    if (!challenge || session?.aborted) return null;

    return this.self.authenticateWithChallenge(
      fingerprint,
      secretKey,
      challenge.challenge,
      secondFactor,
    );
  }

  async authenticateWithChallenge(
    fingerprint: string,
    secretKey: Uint8Array,
    challengeHex: string,
    secondFactor: LoginSecondFactor = {},
  ): Promise<VerifySuccessResponse | null> {
    const session = this.context.runtime.responseRequest.sessionSignal?.();
    const signed = sign(
      this.context.runtime.authChallengeBytes(challengeHex, fingerprint),
      secretKey,
    );
    const response = verifiedLogin(
      await this.context.transport.requestResult(
        verifyOperation,
        {
          body: {
            fingerprint,
            signature: bytesToBase64(signed),
            ...(secondFactor.twoFactor
              ? { twoFactor: secondFactor.twoFactor }
              : {}),
            ...(secondFactor.twoFactorDeviceToken
              ? { twoFactorDeviceToken: secondFactor.twoFactorDeviceToken }
              : {}),
          },
          params: {},
        },
        { retryOnSessionExpired: false },
      ),
    );
    if (!response?.authenticated || session?.aborted) return null;
    this.webSocketTickets.rememberLogin(response);
    return response;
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
}
