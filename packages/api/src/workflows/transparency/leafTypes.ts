import type { TransparencyLeafKind } from "@tearleads/api-shared/schema";
import type {
  KeyingCanonicalJson,
  KeyingVerificationCode,
} from "@tearleads/crypto";

export const TRANSPARENCY_LEAF_VERSION = 1;

export type TransparencyManifestObjectKind = "container" | "document";
export type TransparencyAttachmentEventType =
  "attachment.bind" | "attachment.detach";
export type TransparencyManagedPrincipalType = "organization" | "group";

/** The container or document whose manifest chain a leaf belongs to. */
type ManifestObject = {
  readonly objectKind: TransparencyManifestObjectKind;
  readonly objectId: string;
  readonly organizationId: string;
};

/** Places a leaf in an organization, after the object's previous leaf. */
type OrganizationChain = {
  readonly organizationId: string;
  readonly prevHash: string | null;
};

export type CanonicalTransparencyLeaf =
  | {
      readonly leafKind: "root_identity_pop";
      readonly userId: string;
      readonly rootSigningKeyFingerprint: string;
      readonly rootRecoveryKeyFingerprint: string;
      readonly identityBundleFingerprint: string;
      readonly statementHash: string;
    }
  | {
      readonly leafKind: "user_device_state_head";
      readonly userId: string;
      readonly deviceStateVersion: number;
      readonly prevHash: string | null;
      readonly stateHash: string;
      readonly keyEpoch: number;
      readonly userEncryptionKeyFingerprint: string;
    }
  | (OrganizationChain & {
      readonly leafKind: "principal_policy_head";
      readonly principalType: TransparencyManagedPrincipalType;
      readonly principalId: string;
      readonly policyVersion: number;
      readonly keyEpoch: number;
      readonly stateHash: string;
      readonly keyFingerprint: string;
    })
  | (ManifestObject & {
      readonly leafKind: "access_manifest_head";
      readonly epoch: number;
      readonly prevHash: string | null;
      readonly manifestHash: string;
    })
  | (OrganizationChain & {
      readonly leafKind: "document_content_key_bundle";
      readonly documentId: string;
      readonly contentKeyEpoch: number;
      readonly bundleHash: string;
      readonly linkSetManifestHash: string;
      readonly contentKeyCommitment: string;
    })
  | (OrganizationChain & {
      readonly leafKind: "attachment_binding_event";
      readonly documentId: string;
      readonly slotIdHash: string;
      readonly blobId: string;
      readonly bindingId: string;
      readonly previousBindingId: string | null;
      readonly eventType: TransparencyAttachmentEventType;
      readonly eventHash: string;
      readonly documentManifestHash: string;
    })
  | (ManifestObject & {
      readonly leafKind: "purge_proof";
      readonly prevHash: string;
      readonly eventHash: string;
      readonly sourceContainerId: string | null;
    })
  | (OrganizationChain & {
      readonly leafKind: "document_content_head";
      readonly documentId: string;
      readonly sequence: number;
      readonly writeHeaderHash: string;
      readonly committedVersionVectorHash: string;
    });

export interface PreparedTransparencyLeaf {
  readonly canonicalLeafJson: string;
  readonly isTerminal: boolean;
  readonly leaf: CanonicalTransparencyLeaf;
  readonly leafHash: string;
  readonly leafKind: TransparencyLeafKind;
  readonly lineageHash: string;
  readonly objectKey: string;
  readonly organizationId: string | null;
  readonly prevHash: string | null;
  readonly userId: string | null;
}

export type TransparencyLeafParseResult =
  | { readonly ok: true; readonly value: CanonicalTransparencyLeaf }
  | {
      readonly code: KeyingVerificationCode;
      readonly ok: false;
      readonly reason: string;
    };

export function deriveTransparencyLeafObjectKey(
  leaf: CanonicalTransparencyLeaf,
): string {
  switch (leaf.leafKind) {
    case "root_identity_pop":
      return `user:${leaf.userId}`;
    case "user_device_state_head":
      return `device-chain:${leaf.userId}`;
    case "principal_policy_head":
      return `principal:${leaf.principalType}:${leaf.organizationId}:${leaf.principalId}`;
    case "access_manifest_head":
    case "purge_proof":
      return `manifest:${leaf.objectKind}:${leaf.organizationId}:${leaf.objectId}`;
    case "document_content_key_bundle":
      return `dek:${leaf.organizationId}:${leaf.documentId}`;
    case "attachment_binding_event":
      return `attachment-slot:${leaf.organizationId}:${leaf.documentId}:${leaf.slotIdHash}`;
    case "document_content_head":
      return `content:${leaf.organizationId}:${leaf.documentId}`;
  }
}

export function transparencyLeafPrevHash(
  leaf: CanonicalTransparencyLeaf,
): string | null {
  return leaf.leafKind === "root_identity_pop" ? null : leaf.prevHash;
}

export function transparencyLeafCommitmentHash(
  leaf: CanonicalTransparencyLeaf,
): string {
  switch (leaf.leafKind) {
    case "root_identity_pop":
      return leaf.statementHash;
    case "user_device_state_head":
    case "principal_policy_head":
      return leaf.stateHash;
    case "access_manifest_head":
      return leaf.manifestHash;
    case "document_content_key_bundle":
      return leaf.bundleHash;
    case "attachment_binding_event":
    case "purge_proof":
      return leaf.eventHash;
    case "document_content_head":
      return leaf.writeHeaderHash;
  }
}

export function isTerminalTransparencyLeafKind(
  leafKind: TransparencyLeafKind,
): boolean {
  return leafKind === "root_identity_pop" || leafKind === "purge_proof";
}

export function transparencyLeafScope(leaf: CanonicalTransparencyLeaf): {
  readonly organizationId: string | null;
  readonly userId: string | null;
} {
  switch (leaf.leafKind) {
    case "root_identity_pop":
    case "user_device_state_head":
      return { organizationId: null, userId: leaf.userId };
    default:
      return { organizationId: leaf.organizationId, userId: null };
  }
}

export function documentManifestObjectKey(
  organizationId: string,
  documentId: string,
): string {
  return `manifest:document:${organizationId}:${documentId}`;
}

export function documentScopeOfTransparencyLeaf(
  leaf: CanonicalTransparencyLeaf,
): { readonly documentId: string; readonly organizationId: string } | null {
  switch (leaf.leafKind) {
    case "access_manifest_head":
    case "purge_proof":
      return leaf.objectKind === "document"
        ? { documentId: leaf.objectId, organizationId: leaf.organizationId }
        : null;
    case "document_content_key_bundle":
    case "attachment_binding_event":
    case "document_content_head":
      return {
        documentId: leaf.documentId,
        organizationId: leaf.organizationId,
      };
    default:
      return null;
  }
}

export function buildCanonicalLeafPayloadObject(
  leaf: CanonicalTransparencyLeaf,
): KeyingCanonicalJson {
  return {
    ...leaf,
    objectKey: deriveTransparencyLeafObjectKey(leaf),
    prevHash: transparencyLeafPrevHash(leaf),
    version: TRANSPARENCY_LEAF_VERSION,
  };
}
