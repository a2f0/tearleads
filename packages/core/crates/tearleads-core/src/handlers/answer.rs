//! How a keying handler answers: with the value a verifier accepted or the
//! refusal it gave, as the two cases of its response's `outcome`.

use tearleads_proto::v1::{self as proto, KeyingRefusal};

use crate::keying::Obligations;

/// A response whose `outcome` is an accepted value or a refusal.
pub(super) trait Answer {
    type Accepted;

    fn accepted(value: Self::Accepted) -> Self;
    fn refused(refusal: KeyingRefusal) -> Self;
}

/// The response that carries `answer`, and no obligations.
pub(super) fn respond<Response: Answer, Refused: Into<KeyingRefusal>>(
    answer: Result<Response::Accepted, Refused>,
) -> Response {
    match answer {
        Ok(value) => Response::accepted(value),
        Err(refused) => Response::refused(refused.into()),
    }
}

/// What is owed for `answer` where its verifier refuses before it reaches a
/// signature or not at all: a refusal is then the whole answer.
pub(super) fn owed_if_accepted<T, Refused>(
    answer: &Result<T, Refused>,
    obligations: Obligations,
) -> Vec<proto::SignatureObligation> {
    answer
        .as_ref()
        .map_or_else(|_| Vec::new(), |_| obligations.into_wire())
}

/// Names the case of each response's `outcome` that holds an accepted value,
/// and what the handler gives for it. A list the response has beside its
/// outcome starts empty.
macro_rules! answers {
    ($(
        $response:ident $({ $empty:ident })?: $outcome:ident::$case:ident($accepted:ty),
    )+) => {$(
        impl Answer for proto::$response {
            type Accepted = $accepted;

            fn accepted(value: Self::Accepted) -> Self {
                Self {
                    outcome: Some(proto::$outcome::Outcome::$case(value.into())),
                    $($empty: Vec::new(),)?
                }
            }

            fn refused(refusal: KeyingRefusal) -> Self {
                Self {
                    outcome: Some(proto::$outcome::Outcome::Refusal(refusal)),
                    $($empty: Vec::new(),)?
                }
            }
        }
    )+};
}

answers! {
    AccessEventHashResponse:
        access_event_hash_response::Digest([u8; 32]),
    AccessEventSigningInputResponse:
        access_event_signing_input_response::Value(proto::AccessEventSigningInput),
    CanonicalizeJsonResponse:
        canonicalize_json_response::CanonicalJson(String),
    CheckContainerKekSealedArtifactResponse:
        check_container_kek_sealed_artifact_response::ByteLength(u32),
    CheckSignedNameResponse:
        check_signed_name_response::Accepted(proto::SignedNameAccepted),
    CheckUserDeviceStateSignatureResponse { obligations }:
        check_user_device_state_signature_response::Value(bool),
    ContainerAccessPartHashResponse:
        container_access_part_hash_response::Digest([u8; 32]),
    ContainerAccessStructuralHashResponse:
        container_access_structural_hash_response::Digest([u8; 32]),
    ContainerKekPartHashResponse:
        container_kek_part_hash_response::Digest([u8; 32]),
    ContentRecordNonceDomainHashResponse:
        content_record_nonce_domain_hash_response::Digest([u8; 32]),
    DeriveContainerAccessManifestResponse:
        derive_container_access_manifest_response::Value(proto::ContainerAccessManifestDerived),
    DeriveContainerKekRecipientTargetsResponse:
        derive_container_kek_recipient_targets_response::Value(String),
    DeriveContentKeyKekTargetsResponse:
        derive_content_key_kek_targets_response::Value(String),
    DeriveDocumentLinkSetManifestResponse:
        derive_document_link_set_manifest_response::Value(proto::DocumentLinkSetDerived),
    DevicePairingCommitmentResponse:
        device_pairing_commitment_response::Digest([u8; 32]),
    DocumentContentKeyBundleHashResponse:
        document_content_key_bundle_hash_response::Digest([u8; 32]),
    DocumentContentKeyBundleSigningInputResponse:
        document_content_key_bundle_signing_input_response::Value(proto::DocumentContentKeyBundleSigningInput),
    DocumentContentKeyKeyringHashResponse:
        document_content_key_keyring_hash_response::Digest([u8; 32]),
    DocumentContentKeyPredecessorBridgeHashResponse:
        document_content_key_predecessor_bridge_hash_response::Digest([u8; 32]),
    ExpectedSealedDocumentContentKeyKeyringBytesResponse:
        expected_sealed_document_content_key_keyring_bytes_response::ByteLength(u32),
    FormatDevicePairingSasCodeResponse:
        format_device_pairing_sas_code_response::Value(String),
    FormatDevicePairingTokenResponse:
        format_device_pairing_token_response::Value(String),
    KeyingDomainFrameResponse:
        keying_domain_frame_response::Frame(Vec<u8>),
    KeyingDomainHashResponse:
        keying_domain_hash_response::Digest([u8; 32]),
    NormalizeContainerAccessEventBodyResponse:
        normalize_container_access_event_body_response::Value(proto::ContainerAccessValue),
    NormalizeContainerDeleteBodyResponse:
        normalize_container_delete_body_response::Value(proto::ContainerDeleteBody),
    NormalizeDocumentAccessBodyResponse:
        normalize_document_access_body_response::Json(String),
    NormalizeDocumentContentKeyBundleResponse:
        normalize_document_content_key_bundle_response::Value(proto::DocumentContentKeyBundle),
    NormalizeDocumentContentKeyKeyringResponse:
        normalize_document_content_key_keyring_response::Value(proto::DocumentContentKeyKeyring),
    NormalizeDocumentContentKeyPredecessorBridgeResponse:
        normalize_document_content_key_predecessor_bridge_response::Value(proto::DocumentContentKeyPredecessorBridge),
    NormalizeIdentityStateHeadResponse:
        normalize_identity_state_head_response::Value(proto::IdentityStateHeadValue),
    NormalizePrincipalStateResponse:
        normalize_principal_state_response::Frame(Vec<u8>),
    NormalizeReferencedPrincipalHeadResponse:
        normalize_referenced_principal_head_response::Value(proto::ReferencedPrincipalHeadValue),
    NormalizeReferencedPrincipalHeadsResponse:
        normalize_referenced_principal_heads_response::Value(proto::ReferencedPrincipalHeadList),
    NormalizeSealedUserKeyringResponse:
        normalize_sealed_user_keyring_response::Value(proto::SealedUserKeyringNormalized),
    NormalizeUserDeviceStateBundleResponse:
        normalize_user_device_state_bundle_response::Value(proto::UserDeviceStateBundleNormalized),
    NormalizeUserDeviceStateResponse:
        normalize_user_device_state_response::Value(proto::UserDeviceStateNormalized),
    NormalizeUserKeyEnvelopesResponse:
        normalize_user_key_envelopes_response::Value(proto::UserKeyEnvelopesNormalized),
    OrganizationLeaveRequestFrameResponse:
        organization_leave_request_frame_response::Frame(Vec<u8>),
    OrganizationReplacementFrameResponse:
        organization_replacement_frame_response::Frame(Vec<u8>),
    ParseC2spCosignatureLineResponse:
        parse_c2sp_cosignature_line_response::Cosignature(proto::ParseC2spCosignatureLineSuccess),
    PrincipalHistoryIndexLeafResponse:
        principal_history_index_leaf_response::Digest([u8; 32]),
    PrincipalStateHashResponse:
        principal_state_hash_response::Digest([u8; 32]),
    ReadAccessManifestResponse:
        read_access_manifest_response::Value(proto::AccessManifestRead),
    ReadWriteHeaderResponse:
        read_write_header_response::Value(proto::WriteHeaderRead),
    ResolveContainerPathAccessResponse:
        resolve_container_path_access_response::Value(proto::ContainerPathAccess),
    SignRootIdentityPopResponse:
        sign_root_identity_pop_response::Signed(proto::SignRootIdentityPopSuccess),
    SignTransparencyCheckpointResponse:
        sign_transparency_checkpoint_response::Signed(proto::SignTransparencyCheckpointSuccess),
    StepPrincipalPolicyResponse:
        step_principal_policy_response::Json(String),
    ValidateTransparencyTrustManifestResponse:
        validate_transparency_trust_manifest_response::Valid(proto::ValidateTransparencyTrustManifestSuccess),
    VerifyAccessEventResponse { obligations }:
        verify_access_event_response::Value(proto::AccessEventVerified),
    VerifyAccessManifestResponse:
        verify_access_manifest_response::Value(proto::AccessManifestRead),
    VerifyAttachmentEventResponse { obligations }:
        verify_attachment_event_response::Value(proto::AttachmentEventVerified),
    VerifyContainerAccessManifestResponse:
        verify_container_access_manifest_response::Value(proto::ContainerAccessManifestDerived),
    VerifyContainerDeleteEventResponse:
        verify_container_delete_event_response::Held(bool),
    VerifyContainerKekStateResponse:
        verify_container_kek_state_response::Value(String),
    VerifyDevicePairingRequestResponse { obligations }:
        verify_device_pairing_request_response::Value(bool),
    VerifyDocumentContentKeyBundleResponse { obligations }:
        verify_document_content_key_bundle_response::Value(proto::DocumentContentKeyBundleVerified),
    VerifyDocumentPurgeEventResponse:
        verify_document_purge_event_response::Held(bool),
    VerifyOrganizationReplacementResponse { obligations }:
        verify_organization_replacement_response::Value(proto::OrganizationReplacementVerified),
    VerifyRootIdentityPopResponse:
        verify_root_identity_pop_response::Verified(proto::VerifyRootIdentityPopSuccess),
    VerifyTransparencyCheckpointResponse:
        verify_transparency_checkpoint_response::Verified(proto::VerifyTransparencyCheckpointSuccess),
    VerifyUserDeviceChainResponse { obligations }:
        verify_user_device_chain_response::Value(proto::UserDeviceChainAdvance),
    VerifyUserDeviceHeadArtifactsResponse:
        verify_user_device_head_artifacts_response::Value(proto::UserDeviceHeadArtifacts),
    VerifyUserDeviceStateBundleResponse { obligations }:
        verify_user_device_state_bundle_response::Value(proto::UserDeviceStateBundleVerified),
    VerifyWriteHeaderResponse { obligations }:
        verify_write_header_response::Value(proto::WriteHeaderRead),
}
