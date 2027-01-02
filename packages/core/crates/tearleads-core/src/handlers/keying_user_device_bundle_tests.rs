use tearleads_proto::v1::{
    ArtifactJson, KeyingVerificationCode, NormalizeUserDeviceStateRequest,
    NormalizeUserDeviceStateResponse, UserDeviceStateValue, VerifyUserDeviceHeadArtifactsRequest,
    VerifyUserDeviceHeadArtifactsResponse, VerifyUserDeviceStateBundleRequest,
    VerifyUserDeviceStateBundleResponse, normalize_user_device_state_response,
    verify_user_device_head_artifacts_response, verify_user_device_state_bundle_response,
};

use crate::canonical::parse_canonical_json;
use crate::handlers::testing::{
    artifact, assert_malformed, assert_refused, assert_verification_refusal, rpc_call,
};
use crate::keying::base64::decode_canonical_base64;
use crate::keying::device::vector_scene::scene_json;

const SERVICE: &str = "tearleads.core.v1.UserDeviceStateService";
const SHELL: &str = r#"{"keyEnvelopes":null,"link":null,"sealedUserKeyring":null}"#;

fn scene_bytes(path: &str) -> Vec<u8> {
    let json = scene_json(path);
    let parsed = parse_canonical_json(&json).unwrap();
    decode_canonical_base64(parsed.as_str().expect(path)).unwrap()
}

/// The scene's genesis bundle, as its parts cross.
fn genesis_bundle() -> VerifyUserDeviceStateBundleRequest {
    let user_id = scene_json("identity.userId");
    VerifyUserDeviceStateBundleRequest {
        user_id: user_id.trim_matches('"').to_owned(),
        root_signing_public_key: scene_bytes("identity.rootSigningPublicKey"),
        root_recovery_public_key: scene_bytes("identity.rootRecoveryPublicKey"),
        progress: None,
        bundle: Some(artifact(SHELL)),
        link: Some(artifact(&scene_json("bundles.0.link"))),
        key_envelopes: Some(artifact(&scene_json("bundles.0.keyEnvelopes"))),
        sealed_user_keyring: Some(artifact("null")),
    }
}

fn verify_bundle(
    request: &VerifyUserDeviceStateBundleRequest,
) -> Result<VerifyUserDeviceStateBundleResponse, tearleads_proto::v1::ErrorResponse> {
    rpc_call(&format!("{SERVICE}/VerifyUserDeviceStateBundle"), request)
}

#[test]
fn a_bundle_is_answered_with_its_link_s_advance_and_the_artifacts_its_state_signs() {
    use verify_user_device_state_bundle_response::Outcome;
    let response = verify_bundle(&genesis_bundle()).unwrap();
    assert_eq!(response.obligations.len(), 1);
    let Some(Outcome::Value(verified)) = response.outcome else {
        panic!("expected a bundle, got {:?}", response.outcome);
    };
    assert_eq!(verified.advance.unwrap().head.unwrap().version, 1.0);
    let artifacts = verified.artifacts.unwrap();
    assert_eq!(artifacts.key_envelopes.len(), 2);
    assert_eq!(artifacts.key_envelopes[1].device_id, None);
    assert_eq!(artifacts.sealed_user_keyring, None);
}

#[test]
fn a_bundle_s_shape_is_judged_before_its_link_and_its_artifacts_after_its_signature() {
    use verify_user_device_state_bundle_response::Outcome;
    let refusal_of = |request: &VerifyUserDeviceStateBundleRequest| {
        let response = verify_bundle(request).unwrap();
        let Some(Outcome::Refusal(refusal)) = response.outcome else {
            panic!("expected a refusal, got {:?}", response.outcome);
        };
        (response.obligations.len(), refusal)
    };

    let mut extra = genesis_bundle();
    extra.bundle = Some(artifact(
        r#"{"extra":null,"keyEnvelopes":null,"link":null,"sealedUserKeyring":null}"#,
    ));
    extra.link = Some(artifact("null"));
    let (obligations, refusal) = refusal_of(&extra);
    assert_eq!(obligations, 0);
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::InvalidShape,
        "user device state bundle has unexpected keys: extra,keyEnvelopes,link,sealedUserKeyring",
    );

    // The envelopes are read after the signature: their refusal travels
    // behind the obligation, which the caller checks first.
    let mut no_envelopes = genesis_bundle();
    no_envelopes.key_envelopes = Some(artifact("[]"));
    let (obligations, refusal) = refusal_of(&no_envelopes);
    assert_eq!(obligations, 1);
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::MissingDependency,
        "user key envelopes must include the recovery envelope",
    );

    let mut no_link = genesis_bundle();
    no_link.link = None;
    assert_malformed(&verify_bundle(&no_link).unwrap_err(), "link is required");
}

fn genesis_head() -> UserDeviceStateValue {
    let request = NormalizeUserDeviceStateRequest {
        state: Some(artifact(&scene_json("bundles.0.link.state"))),
        signed: true,
    };
    let response: NormalizeUserDeviceStateResponse =
        rpc_call(&format!("{SERVICE}/NormalizeUserDeviceState"), &request).unwrap();
    match response.outcome {
        Some(normalize_user_device_state_response::Outcome::Value(normalized)) => {
            normalized.state.unwrap()
        }
        other => panic!("expected a state, got {other:?}"),
    }
}

fn head_artifacts(
    head: Option<UserDeviceStateValue>,
    key_envelopes: Option<ArtifactJson>,
    sealed_user_keyring: Option<ArtifactJson>,
) -> Result<VerifyUserDeviceHeadArtifactsResponse, tearleads_proto::v1::ErrorResponse> {
    let request = VerifyUserDeviceHeadArtifactsRequest {
        head,
        key_envelopes,
        sealed_user_keyring,
    };
    rpc_call(
        &format!("{SERVICE}/VerifyUserDeviceHeadArtifacts"),
        &request,
    )
}

#[test]
fn a_head_s_artifacts_are_asked_about_together_or_one_at_a_time_and_never_neither() {
    use verify_user_device_head_artifacts_response::Outcome;
    let envelopes = || Some(artifact(&scene_json("bundles.0.keyEnvelopes")));
    for (key_envelopes, keyring, held) in [
        (envelopes(), Some(artifact("null")), 2),
        (envelopes(), None, 2),
        (None, Some(artifact("null")), 0),
    ] {
        match head_artifacts(Some(genesis_head()), key_envelopes, keyring)
            .unwrap()
            .outcome
        {
            Some(Outcome::Value(artifacts)) => {
                assert_eq!(artifacts.key_envelopes.len(), held);
                assert_eq!(artifacts.sealed_user_keyring, None);
            }
            other => panic!("expected artifacts, got {other:?}"),
        }
    }
    // A keyring at key epoch 1 is one its state does not commit to.
    let keyring = Some(artifact(&scene_json("bundles.2.sealedUserKeyring")));
    assert_refused!(
        head_artifacts(Some(genesis_head()), None, keyring)
            .unwrap()
            .outcome,
        Outcome::Refusal,
        KeyingVerificationCode::MissingDependency,
        "sealed user keyring must be present exactly when its state commits to one"
    );
    assert_malformed(
        &head_artifacts(Some(genesis_head()), None, None).unwrap_err(),
        "key_envelopes or sealed_user_keyring is required",
    );
}

#[test]
fn a_head_that_is_no_verified_state_is_an_rpc_error() {
    let refused = |head: Option<UserDeviceStateValue>, problem: &str| {
        let envelopes = artifact(&scene_json("bundles.0.keyEnvelopes"));
        assert_malformed(
            &head_artifacts(head, Some(envelopes), None).unwrap_err(),
            problem,
        );
    };
    refused(None, "head is required");
    let unsigned = UserDeviceStateValue {
        signer_kind: "server".to_owned(),
        ..genesis_head()
    };
    refused(Some(unsigned), "head names no signer kind");
}

mod pairing {
    use tearleads_proto::v1::{
        DevicePairingApprovalTagRequest, DevicePairingApprovalTagResponse, DevicePairingTokenValue,
        FormatDevicePairingTokenRequest, FormatDevicePairingTokenResponse,
        ParseDevicePairingTokenRequest, ParseDevicePairingTokenResponse,
        VerifyDevicePairingRequestRequest, VerifyDevicePairingRequestResponse,
        device_pairing_approval_tag_response, format_device_pairing_token_response,
        verify_device_pairing_request_response,
    };

    use super::SERVICE;
    use crate::handlers::testing::{artifact, assert_malformed, rpc_call};

    const ID: &str = "0123456789abcdef0123456789abcdef";
    const NONCE: &str = "fedcba9876543210fedcba9876543210";
    const APPROVAL: &str = r#"{"pairingId":"p","userId":"u","rootSigningPublicKey":"s","rootRecoveryPublicKey":"r","headStateHash":"h"}"#;

    fn token() -> DevicePairingTokenValue {
        DevicePairingTokenValue {
            pairing_id: ID.to_owned(),
            pairing_nonce_hex: NONCE.to_uppercase(),
            commitment_hex: "ab".repeat(32),
        }
    }

    #[test]
    fn a_token_is_formatted_in_lowercase_and_parsed_back() {
        let request = FormatDevicePairingTokenRequest {
            token: Some(token()),
        };
        let formatted: FormatDevicePairingTokenResponse =
            rpc_call(&format!("{SERVICE}/FormatDevicePairingToken"), &request).unwrap();
        let Some(format_device_pairing_token_response::Outcome::Value(text)) =
            formatted.outcome.clone()
        else {
            panic!("expected a token");
        };
        assert_eq!(
            text,
            format!("tearleads-pair:v1:{ID}:{NONCE}:{}", "ab".repeat(32))
        );
        let parsed: ParseDevicePairingTokenResponse = rpc_call(
            &format!("{SERVICE}/ParseDevicePairingToken"),
            &ParseDevicePairingTokenRequest { raw: text },
        )
        .unwrap();
        let parsed = parsed.token.clone().unwrap();
        assert_eq!(parsed.pairing_nonce_hex, NONCE);

        let none: Result<FormatDevicePairingTokenResponse, _> = rpc_call(
            &format!("{SERVICE}/FormatDevicePairingToken"),
            &FormatDevicePairingTokenRequest { token: None },
        );
        assert_malformed(&none.unwrap_err(), "token is required");
    }

    fn approval_tag(
        nonce: &str,
        approval_tag: Option<String>,
    ) -> Option<device_pairing_approval_tag_response::Outcome> {
        let request = DevicePairingApprovalTagRequest {
            approval: Some(artifact(APPROVAL)),
            pairing_nonce_hex: nonce.to_owned(),
            approval_tag,
        };
        let response: DevicePairingApprovalTagResponse =
            rpc_call(&format!("{SERVICE}/DevicePairingApprovalTag"), &request).unwrap();
        response.outcome
    }

    #[test]
    fn an_approval_tag_is_computed_without_a_tag_and_verified_with_one() {
        use device_pairing_approval_tag_response::Outcome;
        let Some(Outcome::Tag(tag)) = approval_tag(NONCE, None) else {
            panic!("expected a tag");
        };
        assert_eq!(tag.len(), 32);
        let hex = crate::encode_lower_hex(&tag);
        assert_eq!(
            approval_tag(NONCE, Some(hex.clone())),
            Some(Outcome::Verified(true))
        );
        // Under another nonce it is another tag, and a nonce that is none
        // verifies nothing and computes nothing.
        assert_eq!(
            approval_tag(ID, Some(hex.clone())),
            Some(Outcome::Verified(false))
        );
        assert_eq!(
            approval_tag("nonce", Some(hex)),
            Some(Outcome::Verified(false))
        );
        assert!(matches!(
            approval_tag("nonce", None),
            Some(Outcome::Refusal(_))
        ));
    }

    #[test]
    fn a_request_without_keys_of_the_right_sizes_names_no_signature() {
        use verify_device_pairing_request_response::Outcome;
        let request = VerifyDevicePairingRequestRequest {
            request: Some(artifact(
                r#"{"deviceId":"d","signingPublicKey":"AAAA","encapsulationPublicKey":"AAAA","selfSignature":"AAAA"}"#,
            )),
        };
        let response: VerifyDevicePairingRequestResponse =
            rpc_call(&format!("{SERVICE}/VerifyDevicePairingRequest"), &request).unwrap();
        assert_eq!(response.outcome, Some(Outcome::Value(false)));
        assert_eq!(response.obligations.len(), 0);
    }
}
