// Write-time sanity cap on lifetime rotations. Sized to be unreachable by
// legitimate use; it exists to stop runaway rotation loops and to give the
// keyring length equation a hard ceiling, not to budget rotations. Defined
// with the wire arithmetic in @tearleads/validators so every layer shares
// one equation.
export {
  MAX_CONTAINER_KEY_EPOCH,
  MAX_DOCUMENT_CONTENT_KEY_EPOCH,
} from "@tearleads/validators/util";
export * from "./access/accessEvent";
export * from "./access/accessEventTypes";
export type { VerifiedAccessManifestCheckpointEvidence } from "./access/accessManifestSnapshotTypes";
export * from "./access/accessManifestTypes";
export { ACCESS_MANIFEST_VERIFICATION_REVISION } from "./access/accessManifestVerificationRevision";
export * from "./access/accessManifestVerificationTypes";
export * from "./access/checkpoints";
export * from "./containerAccess/containerAccess";
export { MAX_CONTAINER_RECITATION_EPOCH } from "./containerAccess/containerAccessReciteBody";
export * from "./containerAccess/containerAccessTypes";
export {
  type ContainerDeleteAccessEventBody,
  normalizeContainerDeleteAccessEventBody,
  type VerifyContainerDeleteEventInput,
  verifyContainerDeleteEvent,
} from "./containerAccess/containerDelete";
export {
  removeReferencedUserDeviceHead,
  upsertReferencedUserDeviceHead,
} from "./containerAccess/containerUserDeviceReferences";
export { computeBlobAccessManifestHash } from "./containerKek/blobAccessManifest";
export {
  computeBlobContentKeyTargetHash,
  deriveBlobKekTargets,
} from "./containerKek/blobKeyTargets";
export * from "./containerKek/containerKek";
export {
  assertSealedContainerKekKeyringLength,
  CONTAINER_KEK_KEYRING_ENTRY_BYTES,
  CONTAINER_KEK_KEYRING_HEADER_BYTES,
  computeContainerKekKeyringHash,
  expectedSealedContainerKekKeyringBytes,
  normalizeContainerKekKeyring,
  openContainerKekKeyring,
  sealContainerKekKeyring,
  verifyContainerKekKeyringEntry,
} from "./containerKek/containerKekKeyring";
export {
  computeContainerKekMaterialId,
  isContainerKekMaterialId,
} from "./containerKek/containerKekMaterial";
export {
  computeContainerKekPredecessorBridgeHash,
  createContainerKekPredecessorBridge,
  normalizeContainerKekPredecessorBridge,
  unwrapContainerKekPredecessorBridge,
} from "./containerKek/containerKekPredecessor";
export * from "./containerKek/containerKekTypes";
export {
  deriveContainerKekWrappingPublicKey,
  unwrapContainerKekParentWrap,
} from "./containerKek/containerKekWrapping";
export { containerUserRecipientKeyFromHead } from "./containerKek/containerUserRecipientKey";
export * from "./containerKek/contentKeyTargetTypes";
export {
  computeDocumentContentKeyTargetHash,
  deriveDocumentKekTargets,
} from "./containerKek/documentKeyTargets";
export {
  computeContainerKekRecipientTargetHash,
  derivePrincipalRecipientKeyEpochId,
} from "./containerKek/recipientTargets";
export {
  type ArtifactSigner,
  deviceSignerName,
  parseArtifactSigner,
  sameArtifactSignerDevice,
} from "./core/artifactSigner";
export * from "./core/canonical";
export {
  computeAccessManifestBundleDigest,
  computeContainerKekLevelDigest,
  isKeyingCanonicalJson,
  readKeyingCanonicalJson,
} from "./core/canonicalJsonGuard";
export * from "./core/canonicalJsonTypes";
export type { KeyingHashDomain } from "./core/keyingHashDomains";
export {
  type KeyingVerificationCode,
  KeyingVerificationError,
  type KeyingVerificationResult,
} from "./core/verificationError";
export {
  normalizeAttachmentAccessEventBody,
  verifyAttachmentBindingEvent,
  verifyAttachmentDetachEvent,
} from "./documentAccess/attachmentAccessEvent";
export * from "./documentAccess/attachmentAccessTypes";
export * from "./documentAccess/documentAccess";
export { normalizeDocumentAccessEventBody } from "./documentAccess/documentAccessBody";
export * from "./documentAccess/documentAccessTypes";
export { deriveDocumentLinkSetManifest } from "./documentAccess/documentLinkSetManifest";
export {
  type DocumentPurgeAccessEventBody,
  normalizeDocumentPurgeAccessEventBody,
  type VerifyDocumentPurgeEventInput,
  verifyDocumentPurgeEvent,
} from "./documentAccess/documentPurge";
export {
  computeDocumentContentKeyBundleHash,
  normalizeSignedDocumentContentKeyBundle,
  normalizeUnsignedDocumentContentKeyBundle,
  signDocumentContentKeyBundle,
  type VerifyDocumentContentKeyBundleInput,
  verifyDocumentContentKeyBundle,
} from "./documentContentKey/documentContentKeyBundle";
export {
  assertDocumentContentKeyMatchesCommitment,
  DOCUMENT_CONTENT_RECORD_HKDF_SALT,
  deriveDocumentContentKeyCommitment,
} from "./documentContentKey/documentContentKeyCommitment";
export {
  assertSealedDocumentContentKeyKeyringLength,
  computeDocumentContentKeyKeyringHash,
  DOCUMENT_CONTENT_KEY_KEYRING_ENTRY_BYTES,
  DOCUMENT_CONTENT_KEY_KEYRING_HEADER_BYTES,
  expectedSealedDocumentContentKeyKeyringBytes,
  normalizeDocumentContentKeyKeyring,
  openDocumentContentKeyKeyring,
  sealDocumentContentKeyKeyring,
  verifyDocumentContentKeyKeyringEntry,
} from "./documentContentKey/documentContentKeyKeyring";
export {
  computeDocumentContentKeyPredecessorBridgeHash,
  createDocumentContentKeyPredecessorBridge,
  normalizeDocumentContentKeyPredecessorBridge,
  unwrapDocumentContentKeyPredecessorBridge,
} from "./documentContentKey/documentContentKeyPredecessor";
export {
  DOCUMENT_CONTENT_KEY_KEYRING_SEAL_SUITE,
  DOCUMENT_CONTENT_KEY_PREDECESSOR_WRAP_SUITE,
  type DocumentContentKeyKeyring,
  type DocumentContentKeyKeyringEntry,
  type DocumentContentKeyPredecessorBridge,
  makeVerifiedDocumentContentKeyBundle,
  type SignedDocumentContentKeyBundle,
  type UnsignedDocumentContentKeyBundle,
  type VerifiedDocumentContentKeyBundle,
  type VerifiedDocumentContentKeyKeyringEntry,
} from "./documentContentKey/documentContentKeyTypes";
export * from "./principalPolicy/principalPolicy";
export type {
  PrincipalPolicyExternalAuthority,
  PrincipalPolicyExternalAuthorityState,
} from "./principalPolicy/principalPolicyExternalAuthorityTypes";
export {
  selectPrincipalPolicyAuthorization,
  type VerifiedPrincipalPolicySelection,
} from "./principalPolicy/principalPolicySelection";
export type {
  PrincipalPolicyTransitionMismatch,
  PrincipalPolicyTransitionMismatchCode,
} from "./principalPolicy/principalPolicyTransition";
export {
  getPrincipalPolicyTransitionMismatch,
  getPrincipalPolicyTransitionMismatchReason,
} from "./principalPolicy/principalPolicyTransition";
export type {
  AnyVerifiedPrincipalPolicy,
  ManagedPrincipalKind,
  PrincipalPolicyAuthorization,
  PrincipalPolicyBundle,
  PrincipalPolicyCheckpoint,
  PrincipalPolicyMemberEnvelopes,
  PrincipalPolicyPayload,
  PrincipalPolicySignedState,
  PrincipalPolicySignerPublicKey,
  PrincipalPolicySnapshot,
  PrincipalPolicyStateChainEntry,
  ReferencedPrincipalHead,
  VerifiedPrincipalPolicy,
  VerifiedPrincipalPolicySnapshot,
  VerifyPrincipalPolicyBundleInput,
  VerifyPrincipalPolicySnapshotInput,
} from "./principalPolicy/principalPolicyTypes";
export { makeVerifiedPrincipalPolicy } from "./principalPolicy/principalPolicyTypes";
export {
  type PrincipalPolicyCurrent,
  type VerifiedPrincipalPolicyCurrent,
  verifyPrincipalPolicyCurrent,
} from "./principalPolicyCurrent/principalPolicyCurrent";
export { verifyPrincipalPolicyBundleAgainstHistory } from "./principalPolicyHistory/principalPolicyBundleHistory";
export {
  createPrincipalPolicyHistoryVerifier,
  restorePrincipalPolicyHistoryVerifier,
} from "./principalPolicyHistory/principalPolicyHistory";
export type { PrincipalHistoryIndexNode } from "./principalPolicyHistory/principalPolicyHistoryIndex";
export {
  createPrincipalHistoryIndexProof,
  principalHistoryIndexLeaf,
  resolvePrincipalHistoryIndexProof,
} from "./principalPolicyHistory/principalPolicyHistoryIndex";
export { PRINCIPAL_HISTORY_VERIFICATION_REVISION } from "./principalPolicyHistory/principalPolicyHistoryPage";
export type { PrincipalPolicyHistoryReferenceProof } from "./principalPolicyHistory/principalPolicyHistoryReferences";
export { verifyPrincipalPolicyHistoryReferences } from "./principalPolicyHistory/principalPolicyHistoryReferences";
export type { PrincipalHistorySigner } from "./principalPolicyHistory/principalPolicyHistorySigners";
export type {
  PrincipalPolicyHistoryInput,
  PrincipalPolicyHistoryPage,
  PrincipalPolicyHistoryProgressOptions,
  PrincipalPolicyHistoryVerifier,
  VerifiedPrincipalPolicyHistory,
} from "./principalPolicyHistory/principalPolicyHistoryTypes";
export { PRINCIPAL_HISTORY_PAGE_ENTRY_LIMIT } from "./principalPolicyHistory/principalPolicyHistoryTypes";
export {
  type VerifyTransparencyConsistencyProofInput,
  type VerifyTransparencyInclusionProofInput,
  verifyTransparencyConsistencyProof,
  verifyTransparencyInclusionProof,
} from "./transparency/transparencyProofs";
export {
  computeTransparencyMerkleRoot,
  createTransparencyConsistencyProof,
  createTransparencyInclusionProof,
  largestPowerOfTwoLessThan,
} from "./transparency/transparencyTree";
export * from "./transparency/transparencyTypes";
export {
  computeDevicePairingApprovalTag,
  computeDevicePairingCommitment,
  createDevicePairingNonceHex,
  DEVICE_PAIRING_NONCE_BYTES,
  type DevicePairingApprovalPayload,
  type DevicePairingRequestInput,
  type DevicePairingToken,
  formatDevicePairingSasCode,
  formatDevicePairingToken,
  parseDevicePairingToken,
  signDevicePairingRequest,
  verifyDevicePairingApprovalTag,
  verifyDevicePairingRequest,
} from "./userDeviceState/devicePairing";
export {
  openDevicePairingDescriptor,
  sealDevicePairingDescriptor,
} from "./userDeviceState/devicePairingDescriptor";
export {
  resolveUserDeviceSigner,
  verifyUserDeviceChain,
} from "./userDeviceState/userDeviceChain";
export {
  normalizeUserDeviceDescriptor,
  openUserDeviceDescriptor,
  userDeviceDescriptorRefusal,
} from "./userDeviceState/userDeviceDescriptor";
export {
  deriveUserRecipientKeyEpochId,
  normalizeReferencedUserDeviceHead,
  normalizeReferencedUserDeviceHeads,
  parseUserRecipientKeyEpochId,
  referencedUserDeviceKey,
} from "./userDeviceState/userDeviceHead";
export { openUserDeviceLabel } from "./userDeviceState/userDeviceLabel";
export {
  computeUserDeviceStateHash,
  normalizeSignedUserDeviceState,
} from "./userDeviceState/userDeviceState";
export {
  type AuthoredUserDevice,
  type AuthoredUserDeviceState,
  type AuthorUserDeviceStateInput,
  authorUserDeviceState,
  type UserDeviceStateAuthor,
} from "./userDeviceState/userDeviceStateAuthoring";
export {
  normalizeUserDeviceStateBundle,
  recoverUserKeyEpochSecrets,
  type VerifiedUserDeviceStateBundle,
  verifyUserDeviceHeadArtifacts,
  verifyUserDeviceStateBundle,
} from "./userDeviceState/userDeviceStateBundle";
export { activeUserDevices } from "./userDeviceState/userDeviceStateTransition";
export {
  type ReferencedUserDeviceHead,
  type SealedUserKeyring,
  type SignedUserDeviceState,
  type UnsignedUserDeviceState,
  USER_DEVICE_STATE_SUITE,
  USER_KEYRING_SEAL_SUITE,
  type UserDeviceChainDevice,
  type UserDeviceChainKeyEpoch,
  type UserDeviceChainProgress,
  type UserDeviceEntry,
  type UserDevicePublicKeys,
  type UserDeviceStateBundle,
  type UserDeviceStateLink,
  type UserDeviceStateSignerKind,
  type UserKeyEnvelope,
  type UserKeyEnvelopeRecipientKind,
  type UserKeyringEntry,
  type UserRootIdentity,
} from "./userDeviceState/userDeviceStateTypes";
export { unwrapUserKeyEpochSecret } from "./userDeviceState/userKeyEnvelopes";
export {
  createUserKeyEpochSecret,
  deriveUserEncryptionKeyPair,
} from "./userDeviceState/userKeyEpoch";
export { openUserKeyring } from "./userDeviceState/userKeyring";
export * from "./writeHeader/writeHeader";
export * from "./writeHeader/writeHeaderTypes";
