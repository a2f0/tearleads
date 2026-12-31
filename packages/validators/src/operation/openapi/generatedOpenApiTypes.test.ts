import { expect, test } from "bun:test";
import type {
  ChallengeRequest,
  CreateOrganizationRequest,
  DocumentSyncRequest,
  RegistrationRequest,
  VerifyRequest,
} from "../../request";
import type {
  ChallengeErrorResponse,
  ChallengeResponse,
  CreateOrganizationResponse,
  DestroySessionResponse,
  DocumentNotFoundErrorResponse,
  DocumentSyncBadRequestErrorResponse,
  DocumentSyncErrorResponse,
  DocumentSyncResponse,
  ErrorResponse,
  ListSessionsResponse,
  OrganizationDataUsageResponse,
  PaymentRequiredErrorResponse,
  RegistrationConflictResponse,
  RegistrationResponse,
  SessionFailureResponse,
  UserIdentityResponse,
  VerifyFailureResponse,
  VerifySuccessResponse,
  WebSocketTicketResponse,
} from "../../response";
import { documentSyncOperation } from "../documentSync";
import type {
  $defs,
  components,
  operations,
  paths,
  webhooks,
} from "../generatedOpenApi";
import type {
  createSyncRequest,
  createSyncResponse,
} from "./openApiTestFixtures";
import {
  assertTypes,
  type IsAssignable,
  type IsEqual,
  type IsNotEqual,
  type NormalizeWireType,
  type OperationJsonRequest,
  type OperationJsonResponse,
  type OperationPathParams,
  type PathOperationMatches,
  type RequestWireEqual,
  type ResponseWireEqual,
  type WireEqual,
} from "./openApiTypeAssertions.testUtils";

// Request metadata is intentionally opaque to consumers of stored envelopes.
// Its refined runtime/OpenAPI shape is asserted in contentKeyEnvelopeSchema.test.
type OpaqueEnvelopeMetadata<Value> = Value extends readonly (infer Item)[]
  ? OpaqueEnvelopeMetadata<Item>[]
  : Value extends object
    ? {
        [Key in keyof Value]: Key extends "wrappingMetadata"
          ? Record<string, unknown>
          : OpaqueEnvelopeMetadata<Value[Key]>;
      }
    : Value;
type LooseWireObject<Shape> = Shape & Record<string, unknown>;
type SyncRequest = OperationJsonRequest<"documents.sync">;
type SyncResponse = OperationJsonResponse<"documents.sync">;
type SyncPathParams = OperationPathParams<"documents.sync">;
type SyncFailureStatus = Exclude<
  keyof operations["documents.sync"]["responses"],
  200
>;
type DeclaredSyncFailureStatus =
  (typeof documentSyncOperation.failureStatuses)[number];
type EmptyGeneratedComponents = {
  responses: never;
  parameters: never;
  requestBodies: never;
  headers: never;
  pathItems: never;
};

test("generated OpenAPI types match the document sync structural contract", () => {
  assertTypes<
    [
      IsEqual<webhooks, Record<string, never>>,
      IsEqual<$defs, Record<string, never>>,
      IsEqual<Omit<components, "schemas">, EmptyGeneratedComponents>,
      IsNotEqual<
        NormalizeWireType<
          LooseWireObject<{
            nested: LooseWireObject<{ optionalField?: string }>;
          }>
        >,
        NormalizeWireType<LooseWireObject<{ nested: LooseWireObject<object> }>>
      >,
      IsNotEqual<
        NormalizeWireType<LooseWireObject<{ value: string | null }>>,
        NormalizeWireType<LooseWireObject<{ value: null }>>
      >,
      IsAssignable<
        paths["/documents/{documentId}/sync"]["post"],
        operations["documents.sync"]
      >,
      IsAssignable<SyncPathParams, { documentId: string }>,
      IsAssignable<{ documentId: string }, SyncPathParams>,
      WireEqual<OpaqueEnvelopeMetadata<SyncRequest>, DocumentSyncRequest>,
      WireEqual<SyncResponse, DocumentSyncResponse>,
      IsAssignable<SyncRequest, DocumentSyncRequest>,
      IsAssignable<SyncResponse, DocumentSyncResponse>,
      ResponseWireEqual<"documents.sync", DocumentSyncErrorResponse, 409>,
      ResponseWireEqual<"documents.sync", DocumentNotFoundErrorResponse, 404>,
      ResponseWireEqual<"documents.sync", ErrorResponse, 413>,
      ResponseWireEqual<"documents.sync", SessionFailureResponse, 401>,
      IsAssignable<ReturnType<typeof createSyncRequest>, SyncRequest>,
      IsAssignable<ReturnType<typeof createSyncResponse>, SyncResponse>,
      IsAssignable<SyncFailureStatus, DeclaredSyncFailureStatus>,
      IsAssignable<DeclaredSyncFailureStatus, SyncFailureStatus>,
      ResponseWireEqual<
        "documents.sync",
        DocumentSyncBadRequestErrorResponse,
        400
      >,
      ResponseWireEqual<"documents.sync", ErrorResponse, 403>,
      ResponseWireEqual<"documents.sync", PaymentRequiredErrorResponse, 402>,
    ]
  >();

  expect(documentSyncOperation.method).toBe("POST");
  expect(documentSyncOperation.path).toBe("/documents/{documentId}/sync");
});

test("generated OpenAPI types match the auth structural contracts", () => {
  assertTypes<
    [
      RequestWireEqual<"auth.challenge", ChallengeRequest>,
      ResponseWireEqual<"auth.challenge", ChallengeResponse>,
      ResponseWireEqual<"auth.challenge", ChallengeErrorResponse, 400>,
      RequestWireEqual<"auth.verify", VerifyRequest>,
      IsEqual<
        Pick<
          NormalizeWireType<OperationJsonResponse<"auth.verify">>,
          "authenticated" | "organizationId" | "token" | "userId"
        >,
        Pick<
          NormalizeWireType<VerifySuccessResponse>,
          "authenticated" | "organizationId" | "token" | "userId"
        >
      >,
      IsEqual<
        Pick<
          NormalizeWireType<OperationJsonResponse<"auth.verify", 401>>,
          "authenticated" | "error"
        >,
        Pick<
          NormalizeWireType<VerifyFailureResponse>,
          "authenticated" | "error"
        >
      >,
      PathOperationMatches<"/auth/challenge", "post", "auth.challenge">,
      PathOperationMatches<"/auth/verify", "post", "auth.verify">,
      IsAssignable<OperationJsonRequest<"auth.register">, RegistrationRequest>,
      IsAssignable<
        OperationJsonResponse<"auth.register">,
        RegistrationResponse
      >,
      ResponseWireEqual<"auth.register", RegistrationConflictResponse, 409>,
      PathOperationMatches<"/auth/register", "post", "auth.register">,
      IsAssignable<operations["auth.logout"], { requestBody?: never }>,
      ResponseWireEqual<"auth.logout", DestroySessionResponse>,
      ResponseWireEqual<"auth.sessions.list", ListSessionsResponse>,
      IsAssignable<
        OperationPathParams<"auth.sessions.destroy">,
        { sessionId: string }
      >,
      IsAssignable<
        { sessionId: string },
        OperationPathParams<"auth.sessions.destroy">
      >,
      ResponseWireEqual<"auth.sessions.destroy", DestroySessionResponse>,
      ResponseWireEqual<"auth.sessions.destroy", ErrorResponse, 400>,
      IsAssignable<
        OperationPathParams<"auth.userIdentity">,
        { userId: string }
      >,
      ResponseWireEqual<"auth.userIdentity", UserIdentityResponse>,
      ResponseWireEqual<"auth.webSocketTicket", WebSocketTicketResponse>,
      PathOperationMatches<"/auth/logout", "post", "auth.logout">,
      PathOperationMatches<"/auth/sessions", "get", "auth.sessions.list">,
      PathOperationMatches<
        "/auth/sessions/{sessionId}",
        "delete",
        "auth.sessions.destroy"
      >,
      PathOperationMatches<
        "/auth/user-identity/{userId}",
        "get",
        "auth.userIdentity"
      >,
      PathOperationMatches<"/auth/ws-ticket", "post", "auth.webSocketTicket">,
    ]
  >();
});

test("generated OpenAPI types match the create organization contract", () => {
  assertTypes<
    [
      PathOperationMatches<"/organizations", "post", "organizations.create">,
      IsAssignable<
        OperationJsonRequest<"organizations.create">,
        CreateOrganizationRequest
      >,
      IsAssignable<
        OperationJsonResponse<"organizations.create">,
        CreateOrganizationResponse
      >,
      ResponseWireEqual<"organizations.create", ErrorResponse, 400>,
    ]
  >();
});

test("generated OpenAPI types match the organization data usage contract", () => {
  assertTypes<
    [
      PathOperationMatches<
        "/organizations/{organizationId}/data-usage",
        "get",
        "organizations.dataUsage.get"
      >,
      IsAssignable<
        OperationPathParams<"organizations.dataUsage.get">,
        { organizationId: string }
      >,
      IsAssignable<
        { organizationId: string },
        OperationPathParams<"organizations.dataUsage.get">
      >,
      ResponseWireEqual<
        "organizations.dataUsage.get",
        OrganizationDataUsageResponse
      >,
      ResponseWireEqual<"organizations.dataUsage.get", ErrorResponse, 400>,
    ]
  >();
});
