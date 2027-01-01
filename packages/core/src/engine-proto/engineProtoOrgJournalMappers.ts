import type {
  EngineAbandonPolicyJournalInput,
  EngineAuthoredPrincipalMutation,
  EngineDiscardUnreadablePolicyJournalInput,
  EngineOrgDeviceDataUsageResult,
  EngineOrgDeviceDocumentUsageBreakdown,
  EnginePolicyJournalScope,
  EnginePolicyJournalStatusResult,
} from "../engine/engineWorkflowTypes";
import {
  decodeBase64,
  encodeBase64,
  isRecord,
} from "../engine-wasm/engineWasmCodec";
import { ErrorCode } from "../generated/tearleads/core/v1/rpc_pb";
import {
  type AuthoredPrincipalMutation,
  AuthoredPrincipalMutationKind,
  type GetPolicyJournalStatusResponse,
  type MeasureOrgDeviceDataUsageResponse,
  OrgDeviceDocumentUsageCategory,
  UnreadablePolicyJournalReason,
} from "../generated/tearleads/engine/v1/org_pb";
import { TearleadsCoreError } from "../rpc";
import { createEnumDecoder, createEnumEncoder } from "./engineProtoCodec";

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

export function decodeCanonicalBase64Bytes(
  raw: string,
  field: string,
): Uint8Array {
  if (raw.length === 0 || raw.length % 4 !== 0 || !BASE64_PATTERN.test(raw)) {
    throw new TearleadsCoreError(
      ErrorCode.INVALID_ARGUMENT,
      `'${field}' must be valid canonical base64`,
    );
  }
  let decoded: Uint8Array;
  try {
    decoded = decodeBase64(raw);
  } catch {
    throw new TearleadsCoreError(
      ErrorCode.INVALID_ARGUMENT,
      `'${field}' must be valid canonical base64`,
    );
  }
  if (decoded.byteLength === 0 || encodeBase64(decoded) !== raw) {
    throw new TearleadsCoreError(
      ErrorCode.INVALID_ARGUMENT,
      `'${field}' must be valid canonical base64`,
    );
  }
  return decoded;
}

export const decodeUsageCategory = createEnumDecoder<
  OrgDeviceDocumentUsageCategory,
  EngineOrgDeviceDocumentUsageBreakdown["category"]
>("org usage category", {
  [OrgDeviceDocumentUsageCategory.CONTAINER_METADATA]: "containerMetadata",
  [OrgDeviceDocumentUsageCategory.ROSTER_PROFILES]: "rosterProfiles",
  [OrgDeviceDocumentUsageCategory.ORGANIZATION_METADATA]:
    "organizationMetadata",
  [OrgDeviceDocumentUsageCategory.USER]: "user",
});

const encodeAuthoredMutationKind = createEnumEncoder<
  EngineAuthoredPrincipalMutation["kind"],
  AuthoredPrincipalMutationKind
>("unknown authored principal mutation kind", {
  compound: AuthoredPrincipalMutationKind.COMPOUND,
  "group-create": AuthoredPrincipalMutationKind.GROUP_CREATE,
  "group-delete": AuthoredPrincipalMutationKind.GROUP_DELETE,
});

const decodeAuthoredMutationKind = createEnumDecoder<
  AuthoredPrincipalMutationKind,
  EngineAuthoredPrincipalMutation["kind"]
>("authored mutation kind", {
  [AuthoredPrincipalMutationKind.COMPOUND]: "compound",
  [AuthoredPrincipalMutationKind.GROUP_CREATE]: "group-create",
  [AuthoredPrincipalMutationKind.GROUP_DELETE]: "group-delete",
});

const decodeUnreadableJournalReason = createEnumDecoder<
  UnreadablePolicyJournalReason,
  "authentication" | "format"
>("unreadable journal reason", {
  [UnreadablePolicyJournalReason.AUTHENTICATION]: "authentication",
  [UnreadablePolicyJournalReason.FORMAT]: "format",
});

export function mapOrgDeviceDataUsageResponse(
  res: MeasureOrgDeviceDataUsageResponse,
): EngineOrgDeviceDataUsageResult {
  if (!res.documents || !res.blobs) {
    throw new Error(
      "EngineOrgService/MeasureOrgDeviceDataUsage missing documents or blobs",
    );
  }
  return {
    blobs: {
      blobCount: Number(res.blobs.blobCount),
      byteLength: Number(res.blobs.byteLength),
    },
    documents: {
      breakdown: res.documents.breakdown.map((b) => ({
        byteLength: Number(b.byteLength),
        category: decodeUsageCategory(b.category),
        documentCount: Number(b.documentCount),
      })),
      byteLength: Number(res.documents.byteLength),
      documentCount: Number(res.documents.documentCount),
    },
    organizationId: res.organizationId,
    totalByteLength: Number(res.totalByteLength),
  };
}

export function encodePolicyJournalScope(scope: EnginePolicyJournalScope) {
  return {
    ...(scope.deviceSigner !== undefined && scope.deviceSigner !== null
      ? {
          deviceSigner: {
            deviceId: scope.deviceSigner.deviceId,
            fingerprint: scope.deviceSigner.fingerprint,
          },
        }
      : {}),
    identityTrustDomain: scope.identityTrustDomain,
    organizationId: scope.organizationId,
    signingFingerprint: scope.signingFingerprint,
    userId: scope.userId,
  };
}

function decodeAuthoredMutation(
  m: AuthoredPrincipalMutation,
): EngineAuthoredPrincipalMutation {
  const kind = decodeAuthoredMutationKind(m.kind);
  const parsed: unknown = JSON.parse(m.requestJson);
  if (!isRecord(parsed)) {
    throw new Error("Invalid authored mutation requestJson: expected object");
  }
  return { groupId: m.groupId, kind, request: parsed };
}

export function buildGetPolicyJournalStatusRequest(
  scope: EnginePolicyJournalScope,
  signingPublicKeyBase64: string,
) {
  return {
    scope: encodePolicyJournalScope(scope),
    signingPublicKey: decodeCanonicalBase64Bytes(
      signingPublicKeyBase64,
      "signingPublicKeyBase64",
    ),
  };
}

export function mapPolicyJournalStatusResponse(
  res: GetPolicyJournalStatusResponse,
): EnginePolicyJournalStatusResult {
  switch (res.outcome.case) {
    case "empty":
      return { status: "empty" };
    case "pending": {
      const mutation = res.outcome.value.mutation;
      if (!mutation) {
        throw new Error("PolicyJournalPending missing mutation");
      }
      return { mutation: decodeAuthoredMutation(mutation), status: "pending" };
    }
    case "unreadable":
      return {
        reason: decodeUnreadableJournalReason(res.outcome.value.reason),
        recordId: res.outcome.value.recordId,
        status: "unreadable",
      };
    default:
      throw new Error(
        "EngineOrgService/GetPolicyJournalStatus missing outcome",
      );
  }
}

export function buildAbandonPolicyJournalRequest(
  params: EngineAbandonPolicyJournalInput,
) {
  return {
    acknowledgeUnknownOutcome: params.acknowledgeUnknownOutcome,
    expectedMutation: {
      groupId: params.expectedMutation.groupId,
      kind: encodeAuthoredMutationKind(params.expectedMutation.kind),
      requestJson: JSON.stringify(params.expectedMutation.request),
    },
    scope: encodePolicyJournalScope(params.scope),
    signingPublicKey: decodeCanonicalBase64Bytes(
      params.signingPublicKeyBase64,
      "signingPublicKeyBase64",
    ),
  };
}

export function buildDiscardUnreadablePolicyJournalRequest(
  params: EngineDiscardUnreadablePolicyJournalInput,
) {
  return {
    acknowledgeUnknownOutcome: params.acknowledgeUnknownOutcome,
    expectedRecordId: params.expectedRecordId,
    scope: encodePolicyJournalScope(params.scope),
    signingPublicKey: decodeCanonicalBase64Bytes(
      params.signingPublicKeyBase64,
      "signingPublicKeyBase64",
    ),
  };
}
