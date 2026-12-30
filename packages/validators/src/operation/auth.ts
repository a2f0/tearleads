import { z } from "zod";
import {
  organizationProvisioningRequestRuntimeRefinements,
  organizationProvisioningResponseRuntimeRefinements,
} from "../organizationProvisioningRefinements";
import {
  ChallengeRequestSchema,
  DeleteAccountRequestSchema,
  isChallengeRequest,
  isDeleteAccountRequest,
  isRegistrationRequest,
  isVerifyRequest,
  KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_NAME,
  OptionalKnownTransparencyCheckpointsHeadersSchema,
  RegistrationRequestSchema,
  VerifyRequestSchema,
} from "../request";
import {
  AccountDeletionStatusResponseSchema,
  ChallengeErrorResponseSchema,
  ChallengeResponseSchema,
  DeleteAccountErrorResponseSchema,
  DeleteAccountResponseSchema,
  DeleteAccountUnauthorizedResponseSchema,
  DestroySessionResponseSchema,
  isAccountDeletionStatusResponse,
  isChallengeResponse,
  isDeleteAccountResponse,
  isDestroySessionResponse,
  isListSessionsResponse,
  isRegistrationResponse,
  isUserIdentityResponse,
  isVerifyResponse,
  isWebSocketTicketResponse,
  ListSessionsResponseSchema,
  RegistrationConflictResponseSchema,
  RegistrationResponseSchema,
  registrationCommitCheckpointRefinements,
  UserIdentityResponseSchema,
  VerifyFailureResponseSchema,
  VerifySuccessResponseSchema,
  WebSocketTicketResponseSchema,
} from "../response";
import { sha256HexStringSchema } from "../schema";
import {
  transparencyKnownCheckpointsHeaderRefinement,
  transparencyProofEnvelopeUniqueLogsRefinement,
  transparencyProofOperationRefinements,
} from "../transparencyRefinements";
import { defineJsonOperation, operationFailures } from "./definition";

const AuthPathParamsSchema = z.strictObject({});
const SessionPathParamsSchema = z.strictObject({
  sessionId: sha256HexStringSchema,
});
const UserIdentityPathParamsSchema = z.strictObject({
  userId: z.string(),
});

export const challengeOperation = defineJsonOperation({
  auth: "none",
  body: ChallengeRequestSchema,
  ...operationFailures([400, 404, 500], {
    400: ChallengeErrorResponseSchema,
    404: ChallengeErrorResponseSchema,
  }),
  id: "auth.challenge",
  summary: "Request an auth challenge",
  description:
    "Starts sign-in for a registered identity: the server stores a short-lived random challenge for the signing key fingerprint, and the client signs it and sends the signature to `POST /auth/verify`. The key is the identity's root signing key or the signing key of a device its device chain holds active. No session is needed; an unknown fingerprint, or a removed device's, returns 404.",
  method: "POST",
  params: AuthPathParamsSchema,
  path: "/auth/challenge",
  responses: {
    200: ChallengeResponseSchema,
  },
});

export const verifyOperation = defineJsonOperation({
  auth: "none",
  body: VerifyRequestSchema,
  ...operationFailures([400, 401, 403, 404, 429, 500], {
    400: ChallengeErrorResponseSchema,
    401: VerifyFailureResponseSchema,
    403: VerifyFailureResponseSchema,
    404: VerifyFailureResponseSchema,
    429: VerifyFailureResponseSchema,
  }),
  id: "auth.verify",
  summary: "Verify an auth challenge",
  description:
    "Completes sign-in by checking the challenge signature, bound to the API origin, against the identity's root signing key or its active device's signing key, then opens a session, bound to that device when a device signed in, and returns its bearer token plus the first WebSocket ticket. Each challenge can be used once. A deleted identity's valid signature is refused with 403 and code `account_deleted`, and a suspended identity's valid signature is refused with 403 and code `account_suspended`; clients treat both as terminal. An identity with two-factor authentication turned on also needs an authenticator or recovery code, or a device trust token from an earlier sign-in that asked to remember the device: without one the valid signature gets 401 `two_factor_required`, a wrong code 401 `two_factor_invalid`, and repeated wrong codes 429 `two_factor_locked`.",
  method: "POST",
  params: AuthPathParamsSchema,
  path: "/auth/verify",
  responses: {
    200: VerifySuccessResponseSchema,
  },
});

export const registerOperation = defineJsonOperation({
  auth: "none",
  body: RegistrationRequestSchema,
  ...operationFailures([400, 403, 404, 409, 500, 503], {
    409: RegistrationConflictResponseSchema,
  }),
  headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
  id: "auth.register",
  summary: "Register an identity and bootstrap its root state",
  description:
    "Creates a new identity from its signing and encapsulation public keys and, in one transaction, provisions its personal organization: the reserved `Admins` and `Members` groups, the root container, and their signed policies and metadata documents. The response carries a fresh login challenge, so the client signs in next with `POST /auth/verify`. A signing key that is already registered returns 409, as does a legal terms revision other than the current one, with code `legal_terms_outdated`. A 503 response may follow a committed registration when post-commit transparency proof assembly is unavailable; because retrying `POST /auth/register` then returns 409 and discards the initial challenge, recover by signing in via `POST /auth/challenge` and `POST /auth/verify` and verifying the registered state.",
  method: "POST",
  params: AuthPathParamsSchema,
  path: "/auth/register",
  responses: {
    200: RegistrationResponseSchema,
  },
  runtimeRefinements: [
    ...organizationProvisioningRequestRuntimeRefinements,
    ...organizationProvisioningResponseRuntimeRefinements,
    ...registrationCommitCheckpointRefinements,
    ...transparencyProofOperationRefinements,
  ],
});

export const logoutOperation = defineJsonOperation({
  auth: "session",
  ...operationFailures([401, 500]),
  id: "auth.logout",
  summary: "Destroy the current session",
  description:
    "Ends the session that made the request, so its bearer token stops working. Any signed-in user may call it.",
  method: "POST",
  params: AuthPathParamsSchema,
  path: "/auth/logout",
  responses: {
    200: DestroySessionResponseSchema,
  },
});

export const webSocketTicketOperation = defineJsonOperation({
  auth: "session",
  ...operationFailures([401, 500]),
  id: "auth.webSocketTicket",
  summary: "Mint a one-time WebSocket ticket",
  description:
    "Issues a single-use, short-lived ticket that authenticates one WebSocket upgrade to the realtime hint gateway, because browsers cannot attach an `Authorization` header to a WebSocket handshake. Clients call it before each reconnect; sign-in already returns the first ticket.",
  method: "POST",
  params: AuthPathParamsSchema,
  path: "/auth/ws-ticket",
  responses: {
    200: WebSocketTicketResponseSchema,
  },
});

export const listSessionsOperation = defineJsonOperation({
  auth: "session",
  ...operationFailures([401, 500]),
  id: "auth.sessions.list",
  summary: "List auth sessions",
  description:
    "Lists the signed-in user's live sessions with their creation time, last activity, IP addresses, and signing key fingerprint, flagging the one that made the request. It only ever returns the caller's own sessions.",
  method: "GET",
  params: AuthPathParamsSchema,
  path: "/auth/sessions",
  responses: {
    200: ListSessionsResponseSchema,
  },
});

export const destroySessionOperation = defineJsonOperation({
  auth: "session",
  ...operationFailures([400, 401, 404, 500]),
  id: "auth.sessions.destroy",
  summary: "Destroy a user session",
  description:
    "Signs out one of the caller's own sessions, for example a lost device. A session id that is unknown or belongs to another user returns 404.",
  method: "DELETE",
  params: SessionPathParamsSchema,
  path: "/auth/sessions/{sessionId}",
  responses: {
    200: DestroySessionResponseSchema,
  },
});

export const userIdentityOperation = defineJsonOperation({
  auth: "session",
  ...operationFailures([400, 401, 404, 409, 500, 503]),
  headers: OptionalKnownTransparencyCheckpointsHeadersSchema,
  id: "auth.userIdentity",
  summary: "Get a complete user identity",
  description: `Returns a user's registered signing and encapsulation public keys, fingerprints, required root-identity proof of possession, and an optional unified transparency proof envelope when an active transparency log is configured. Clients may supply \`${KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER_NAME}\` with their pinned per-log tree sizes to receive consistency proofs, and never trust the answer alone before matching an identity link or an existing identity pin. Any signed-in user may call it; an unknown user returns 404.`,
  method: "GET",
  params: UserIdentityPathParamsSchema,
  path: "/auth/user-identity/{userId}",
  responses: {
    200: UserIdentityResponseSchema,
  },
  runtimeRefinements: [
    transparencyKnownCheckpointsHeaderRefinement,
    transparencyProofEnvelopeUniqueLogsRefinement,
  ],
});

export const getAccountDeletionStatusOperation = defineJsonOperation({
  auth: "session",
  ...operationFailures([401, 500]),
  id: "auth.account.deletionStatus",
  summary: "Get account deletion preflight status",
  description:
    "Reports whether the signed-in user may delete their account right now, whether two-factor confirmation is required, any shared organizations where they are the sole remaining administrator, shared organizations whose roster entry will be disabled on deletion, and personal billing status including whether a direct Stripe subscription will be cancelled or an active native store subscription must be acknowledged.",
  method: "GET",
  params: AuthPathParamsSchema,
  path: "/auth/account/deletion-status",
  responses: {
    200: AccountDeletionStatusResponseSchema,
  },
});

export const deleteAccountOperation = defineJsonOperation({
  auth: "session",
  body: DeleteAccountRequestSchema,
  ...operationFailures([400, 401, 409, 429, 500, 502], {
    401: DeleteAccountUnauthorizedResponseSchema,
    409: DeleteAccountErrorResponseSchema,
    429: DeleteAccountErrorResponseSchema,
    502: DeleteAccountErrorResponseSchema,
  }),
  id: "auth.account.delete",
  summary: "Permanently delete the signed-in account",
  description:
    "Permanently deletes the signed-in user's account by cancelling any directly cancellable personal Stripe subscription, tombstoning the identity row while preserving historical device signing keys for shared-organization verification, disabling non-blocking shared-organization roster entries and releasing their seats, scheduling and triggering an immediate personal-organization data purge, and revoking every live session. Refuses platform operators (`409 account_delete_root_forbidden`), sole administrators of shared organizations with other members or active billing (`409 sole_admin_shared_organization`), unacknowledged active native store subscriptions (`409 native_subscription_acknowledgement_required`), missing or invalid second-factor codes (`401` / `429`), and failed Stripe cancellations (`502 stripe_cancellation_failed`) before tombstoning.",
  method: "DELETE",
  params: AuthPathParamsSchema,
  path: "/auth/account",
  responses: {
    200: DeleteAccountResponseSchema,
  },
});

export const isChallengeOperationRequest = isChallengeRequest;
export const isChallengeOperationResponse = isChallengeResponse;
export const isDeleteAccountOperationRequest = isDeleteAccountRequest;
export const isDeleteAccountOperationResponse = isDeleteAccountResponse;
export const isGetAccountDeletionStatusOperationResponse =
  isAccountDeletionStatusResponse;
export const isRegistrationOperationRequest = isRegistrationRequest;
export const isRegistrationOperationResponse = isRegistrationResponse;
export const isVerifyOperationRequest = isVerifyRequest;
export const isVerifyOperationResponse = isVerifyResponse;
export const isLogoutOperationResponse = isDestroySessionResponse;
export const isWebSocketTicketOperationResponse = isWebSocketTicketResponse;
export const isListSessionsOperationResponse = isListSessionsResponse;
export const isDestroySessionOperationResponse = isDestroySessionResponse;
export const isUserIdentityOperationResponse = isUserIdentityResponse;
