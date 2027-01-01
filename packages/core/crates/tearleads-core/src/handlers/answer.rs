//! How a keying handler answers: with the value a verifier accepted or the
//! refusal it gave, as the two cases of its response's `outcome`.

use tearleads_proto::v1::{self as proto, KeyingRefusal};

use crate::keying::Obligations;

/// A response whose `outcome` is an accepted value or a refusal.
pub(super) trait Answer {
    type Accepted;
    /// What the response has beside its outcome: nothing, or [`Owed`].
    type Beside;

    fn answer(outcome: Result<Self::Accepted, KeyingRefusal>, beside: Self::Beside) -> Self;
}

/// The signature checks an answer depends on.
type Owed = (Vec<proto::SignatureObligation>,);

/// The response that carries `answer`. One that has a list of obligations
/// takes [`respond_owing`], so that none can be left out of it.
pub(super) fn respond<Response: Answer<Beside = ()>, Refused: Into<KeyingRefusal>>(
    answer: Result<Response::Accepted, Refused>,
) -> Response {
    Response::answer(answer.map_err(Into::into), ())
}

/// The response that carries `answer`, which is the answer only if the
/// signatures of `obligations` hold, a refusal too.
pub(super) fn respond_owing<Response: Answer<Beside = Owed>, Refused: Into<KeyingRefusal>>(
    answer: Result<Response::Accepted, Refused>,
    obligations: Obligations,
) -> Response {
    Response::answer(answer.map_err(Into::into), (obligations.into_wire(),))
}

/// As [`respond_owing`], where the verifier refuses before it reaches a
/// signature or not at all: a refusal is then the whole answer.
pub(super) fn respond_owing_if_accepted<
    Response: Answer<Beside = Owed>,
    Refused: Into<KeyingRefusal>,
>(
    answer: Result<Response::Accepted, Refused>,
    obligations: Obligations,
) -> Response {
    let owed = answer
        .as_ref()
        .map_or_else(|_| Obligations::new(), |_| obligations);
    respond_owing(answer, owed)
}

/// Names the case of each response's `outcome` that holds an accepted value,
/// what the handler gives for it, and the list of obligations if it has one.
macro_rules! answers {
    ($(
        $response:ident $({ $owed:ident })?: $outcome:ident::$case:ident($accepted:ty),
    )+) => {$(
        impl Answer for proto::$response {
            type Accepted = $accepted;
            type Beside = beside!($($owed)?);

            fn answer(
                outcome: Result<Self::Accepted, KeyingRefusal>,
                beside: Self::Beside,
            ) -> Self {
                use proto::$outcome::Outcome;
                let ($($owed,)?) = beside;
                let outcome = match outcome {
                    Ok(value) => Outcome::$case(value.into()),
                    Err(refusal) => Outcome::Refusal(refusal),
                };
                Self { outcome: Some(outcome), $($owed,)? }
            }
        }
    )+};
}

macro_rules! beside {
    () => {
        ()
    };
    (obligations) => {
        Owed
    };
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::keying::KeyingRefusal as Refusal;

    #[test]
    fn a_refusal_owes_its_signatures_unless_it_is_the_whole_answer() {
        let refused = || Err::<proto::WriteHeaderRead, _>(Refusal::error("too late"));
        let accepted = || Ok::<_, Refusal>(proto::WriteHeaderRead::default());
        let owed = || {
            let mut obligations = Obligations::new();
            obligations.require(
                vec![1],
                vec![2],
                &[3],
                Refusal::error("signature is invalid"),
            );
            obligations
        };
        let count = |response: proto::VerifyWriteHeaderResponse| response.obligations.len();
        assert_eq!(count(respond_owing(refused(), owed())), 1);
        assert_eq!(count(respond_owing(accepted(), owed())), 1);
        assert_eq!(count(respond_owing_if_accepted(refused(), owed())), 0);
        assert_eq!(count(respond_owing_if_accepted(accepted(), owed())), 1);
    }
}
