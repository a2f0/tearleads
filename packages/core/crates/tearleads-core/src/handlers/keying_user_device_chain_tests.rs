use std::collections::BTreeMap;

use serde_json::json;
use tearleads_proto::v1::{
    ArtifactJson, CheckUserDeviceStateSignatureRequest, CheckUserDeviceStateSignatureResponse,
    JsValueKind, KeyingVerificationCode, NormalizeUserDeviceStateRequest,
    NormalizeUserDeviceStateResponse, UserDeviceStateTransitionRequest,
    UserDeviceStateTransitionResponse, UserDeviceStateValue, VerifyUserDeviceChainRequest,
    VerifyUserDeviceChainResponse, check_user_device_state_signature_response,
    normalize_user_device_state_response, verify_user_device_chain_response,
};

use crate::canonical::parse_canonical_json;
use crate::handlers::testing::{
    artifact, assert_malformed, assert_refused, assert_verification_refusal, noted_artifact,
    rpc_call,
};
use crate::keying::base64::decode_canonical_base64;
use crate::keying::device::vector_scene::scene_json;
use crate::keying::limits::{
    MAX_KEYING_ARTIFACT_JSON_BYTES, MAX_KEYING_ARTIFACT_NOTES, ML_DSA87_SIGNATURE_BYTES,
    USER_DEVICE_CHAIN_PAGE_LIMIT,
};
use crate::pqc::ml_dsa87_verify;

const SERVICE: &str = "tearleads.core.v1.UserDeviceStateService";

/// The string the scene holds at `path`, such as a key in base64.
fn scene_text(path: &str) -> String {
    let json = scene_json(path);
    let parsed = parse_canonical_json(&json).unwrap();
    parsed.as_str().expect(path).to_owned()
}

fn scene_bytes(path: &str) -> Vec<u8> {
    decode_canonical_base64(&scene_text(path)).unwrap()
}

/// The scene's chain from genesis: the links at `positions`, in that order.
fn chain_request(positions: &[usize]) -> VerifyUserDeviceChainRequest {
    VerifyUserDeviceChainRequest {
        user_id: scene_text("identity.userId"),
        root_signing_public_key: scene_bytes("identity.rootSigningPublicKey"),
        root_recovery_public_key: scene_bytes("identity.rootRecoveryPublicKey"),
        progress: None,
        links: positions
            .iter()
            .map(|position| artifact(&scene_json(&format!("bundles.{position}.link"))))
            .collect(),
        whole_chain: true,
    }
}

fn verify_chain(
    request: &VerifyUserDeviceChainRequest,
) -> Result<VerifyUserDeviceChainResponse, tearleads_proto::v1::ErrorResponse> {
    rpc_call(&format!("{SERVICE}/VerifyUserDeviceChain"), request)
}

#[test]
fn a_chain_is_answered_with_what_its_links_add_and_the_signatures_left_to_check() {
    let response = verify_chain(&chain_request(&[0, 1, 2])).unwrap();
    let Some(verify_user_device_chain_response::Outcome::Value(advance)) = response.outcome else {
        panic!("expected an advance, got {:?}", response.outcome);
    };
    let head = advance.head.unwrap();
    assert_eq!((head.version, head.key_epoch), (3.0, 2.0));
    assert_eq!(head.signer_kind, "device");
    assert_eq!(advance.state_hashes.len(), 3 * 32);
    assert_eq!(advance.added_devices.len(), 2);
    assert_eq!(advance.opened_key_epochs.len(), 2);
    assert_eq!(advance.removed_device_indexes.len(), 0);

    // The core checked no signature: it named one for each link, each over
    // bytes its signer did sign.
    assert_eq!(response.obligations.len(), 3);
    for obligation in &response.obligations {
        assert_eq!(obligation.signature.len(), ML_DSA87_SIGNATURE_BYTES);
        assert!(ml_dsa87_verify(
            &obligation.signature,
            &obligation.message,
            &obligation.public_key,
            &[],
        ));
        assert_verification_refusal(
            obligation.failure.as_ref().unwrap(),
            KeyingVerificationCode::SignatureMismatch,
            "user device state signature is invalid",
        );
    }
}

#[test]
fn a_refusal_before_any_signature_is_the_whole_answer() {
    let response = verify_chain(&chain_request(&[1])).unwrap();
    assert_eq!(response.obligations.len(), 0);
    assert_refused!(
        response.outcome,
        verify_user_device_chain_response::Outcome::Refusal,
        KeyingVerificationCode::StalePredecessor,
        "user device state transition refused: version_not_contiguous"
    );
}

#[test]
fn a_refusal_at_a_later_link_follows_the_signatures_of_the_links_before_it() {
    let response = verify_chain(&chain_request(&[0, 1, 1, 2])).unwrap();
    assert_eq!(response.obligations.len(), 2);
    assert!(matches!(
        response.outcome,
        Some(verify_user_device_chain_response::Outcome::Refusal(_))
    ));
}

#[test]
fn a_chain_of_no_link_and_no_progress_has_no_genesis() {
    let response = verify_chain(&chain_request(&[])).unwrap();
    assert_refused!(
        response.outcome,
        verify_user_device_chain_response::Outcome::Refusal,
        KeyingVerificationCode::MissingDependency,
        "user device chain has no genesis state"
    );
    // One link at a time, there is no chain to miss a genesis.
    let mut one_link = chain_request(&[]);
    one_link.whole_chain = false;
    assert!(matches!(
        verify_chain(&one_link).unwrap().outcome,
        Some(verify_user_device_chain_response::Outcome::Value(_))
    ));
}

#[test]
fn links_are_held_together_to_what_one_artifact_may_carry() {
    let refused_as_no_link = |request: &VerifyUserDeviceChainRequest| {
        matches!(
            verify_chain(request).unwrap().outcome,
            Some(verify_user_device_chain_response::Outcome::Refusal(_))
        )
    };
    let too_large = |request: &VerifyUserDeviceChainRequest| {
        assert_malformed(
            &verify_chain(request).unwrap_err(),
            "links are larger than a keying request may carry",
        );
    };
    // A quarter of what a request may carry, with its quotation marks.
    let quarter = MAX_KEYING_ARTIFACT_JSON_BYTES / 4 - 2;
    let filler = format!("\"{}\"", "a".repeat(quarter));
    let mut request = chain_request(&[]);
    request.links = vec![artifact(&filler); 4];
    assert!(refused_as_no_link(&request));
    request.links.push(artifact(&filler));
    too_large(&request);

    // What a link's notes carry counts as its text does: a property the text
    // leaves out is spelled only in its note.
    let noted = noted_artifact(
        "{}",
        &["a".repeat(quarter).as_str()],
        JsValueKind::HiddenKey,
        &[],
    );
    request.links = vec![noted.clone(); 4];
    assert!(refused_as_no_link(&request));
    request.links.push(noted);
    too_large(&request);

    // So do the notes themselves, and the links.
    let one_note = noted_artifact("{}", &["a"], JsValueKind::HiddenKey, &[]);
    request.links = vec![one_note.clone(); MAX_KEYING_ARTIFACT_NOTES];
    assert!(refused_as_no_link(&request));
    request.links.push(one_note);
    too_large(&request);
    request.links = vec![artifact("{}"); USER_DEVICE_CHAIN_PAGE_LIMIT as usize + 1];
    too_large(&request);
}

fn normalize(state: ArtifactJson, signed: bool) -> normalize_user_device_state_response::Outcome {
    let request = NormalizeUserDeviceStateRequest {
        state: Some(state),
        signed,
    };
    let response: NormalizeUserDeviceStateResponse =
        rpc_call(&format!("{SERVICE}/NormalizeUserDeviceState"), &request).unwrap();
    response.outcome.unwrap()
}

#[test]
fn a_state_is_answered_with_each_of_its_fields() {
    use normalize_user_device_state_response::Outcome;
    let mut labels = 0;
    for position in 0..3 {
        let text = scene_json(&format!("bundles.{position}.link.state"));
        let Outcome::Value(normalized) = normalize(artifact(&text), true) else {
            panic!("expected state {position}");
        };
        let state = normalized.state.unwrap();
        let devices = state.devices.iter().map(|device| {
            labels += usize::from(device.encrypted_label.is_some());
            let fields = [
                ("deviceId", Some(&device.device_id)),
                (
                    "signingKeyFingerprint",
                    Some(&device.signing_key_fingerprint),
                ),
                (
                    "encapsulationKeyFingerprint",
                    Some(&device.encapsulation_key_fingerprint),
                ),
                ("addedAt", Some(&device.added_at)),
                ("encryptedLabel", device.encrypted_label.as_ref()),
                ("encryptedDescriptor", device.encrypted_descriptor.as_ref()),
            ];
            BTreeMap::from(fields)
        });
        let answered = json!({
            "userId": state.user_id,
            "version": state.version,
            "prevStateHash": state.prev_state_hash,
            "keyEpoch": state.key_epoch,
            "devices": devices.collect::<Vec<_>>(),
            "rootSigningKeyFingerprint": state.root_signing_key_fingerprint,
            "rootRecoveryKeyFingerprint": state.root_recovery_key_fingerprint,
            "userEncryptionKeyFingerprint": state.user_encryption_key_fingerprint,
            "keyEnvelopesHash": state.key_envelopes_hash,
            "sealedUserKeyringHash": state.sealed_user_keyring_hash,
            "signedAt": state.signed_at,
            "signerKind": state.signer_kind,
            "signerDeviceId": state.signer_device_id,
            "signerKeyFingerprint": state.signer_key_fingerprint,
        });
        let mut signed: serde_json::Value = serde_json::from_str(&text).unwrap();
        let fields = signed.as_object_mut().unwrap();
        fields.remove("signature").unwrap();
        fields.remove("suite").unwrap();
        for number in ["version", "keyEpoch"] {
            fields[number] = json!(fields[number].as_f64());
        }
        assert_eq!(answered, signed, "state {position}");
    }
    assert!(labels > 0);
}

#[test]
fn a_signed_state_is_answered_in_canonical_form_with_its_hash_and_signing_bytes() {
    use normalize_user_device_state_response::Outcome;
    let state = scene_json("bundles.1.link.state");
    let Outcome::Value(normalized) = normalize(artifact(&state), true) else {
        panic!("expected a state");
    };
    let signature = scene_text("bundles.1.link.state.signature");
    assert_eq!(
        normalized.signature.map(|held| held == signature),
        Some(true)
    );
    assert_eq!(
        crate::encode_lower_hex(&normalized.state_hash),
        scene_text("progress.1.stateHashes.1")
    );
    assert!(ml_dsa87_verify(
        &scene_bytes("bundles.1.link.state.signature"),
        &normalized.signing_bytes,
        &scene_bytes("progress.0.devices.0.signingPublicKey"),
        &[],
    ));

    // A signed state is no unsigned state, and the reverse.
    let Outcome::Refusal(refusal) = normalize(artifact(&state), false) else {
        panic!("expected a refusal");
    };
    assert_eq!(
        refusal.code,
        i32::from(KeyingVerificationCode::InvalidShape)
    );
}

#[test]
fn a_signature_with_a_lone_surrogate_is_accepted_and_left_to_the_caller() {
    use normalize_user_device_state_response::Outcome;
    let signature = scene_text("bundles.1.link.state.signature");
    let state = scene_json("bundles.1.link.state").replace(&signature, "\u{fffd}");
    let noted = noted_artifact(
        &state,
        &["signature"],
        JsValueKind::IllFormedString,
        &[0xd800],
    );
    let Outcome::Value(normalized) = normalize(noted, true) else {
        panic!("expected a state");
    };
    assert_eq!(normalized.signature, None);
    assert!(normalized.state.is_some());
}

fn check_signature(signer_path: &str) -> CheckUserDeviceStateSignatureResponse {
    let request = CheckUserDeviceStateSignatureRequest {
        state: Some(artifact(&scene_json("bundles.1.link.state"))),
        signer_public_key: scene_bytes(signer_path),
    };
    rpc_call(
        &format!("{SERVICE}/CheckUserDeviceStateSignature"),
        &request,
    )
    .unwrap()
}

#[test]
fn a_state_s_signature_is_an_obligation_under_the_key_its_signer_fields_name() {
    use check_user_device_state_signature_response::Outcome;
    let named = check_signature("progress.0.devices.0.signingPublicKey");
    assert_eq!(named.outcome, Some(Outcome::Value(true)));
    assert_eq!(named.obligations.len(), 1);

    let other = check_signature("stranger.signingPublicKey");
    assert_eq!(other.obligations.len(), 0);
    assert_refused!(
        other.outcome,
        Outcome::Refusal,
        KeyingVerificationCode::SignerMismatch,
        "user device state signer fingerprint does not match the signer public key"
    );
}

fn transition(
    next: Option<UserDeviceStateValue>,
) -> Result<UserDeviceStateTransitionResponse, tearleads_proto::v1::ErrorResponse> {
    let request = UserDeviceStateTransitionRequest {
        previous: None,
        next,
    };
    rpc_call(&format!("{SERVICE}/UserDeviceStateTransition"), &request)
}

#[test]
fn a_trusted_state_that_is_not_one_is_an_rpc_error() {
    use normalize_user_device_state_response::Outcome;
    let Outcome::Value(normalized) = normalize(artifact(&scene_json("bundles.1.link.state")), true)
    else {
        panic!("expected a state");
    };
    let state = normalized.state.unwrap();
    // The paired state is version 2: it follows no genesis.
    assert_eq!(
        transition(Some(state.clone())).unwrap().mismatch,
        "version_not_contiguous"
    );
    assert_malformed(&transition(None).unwrap_err(), "next is required");
    let unsigned = UserDeviceStateValue {
        signer_kind: "server".to_owned(),
        ..state
    };
    assert_malformed(
        &transition(Some(unsigned)).unwrap_err(),
        "next names no signer kind",
    );
}
