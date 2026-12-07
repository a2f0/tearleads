use tearleads_proto::v1::{
    FormatDevicePairingSasCodeRequest, FormatDevicePairingSasCodeResponse, JsValueKind,
    KeyingVerificationCode, NormalizeSealedUserKeyringRequest, NormalizeSealedUserKeyringResponse,
    NormalizeUserDeviceStateBundleRequest, NormalizeUserDeviceStateBundleResponse,
    NormalizeUserKeyEnvelopesRequest, NormalizeUserKeyEnvelopesResponse,
    VerifyDevicePairingRequestRequest, VerifyDevicePairingRequestResponse,
    format_device_pairing_sas_code_response, normalize_sealed_user_keyring_response,
    normalize_user_device_state_bundle_response, normalize_user_key_envelopes_response,
    verify_device_pairing_request_response,
};

use crate::canonical::parse_canonical_json;
use crate::handlers::testing::{
    artifact, assert_malformed, assert_verification_refusal, noted_artifact, rpc_call,
};
use crate::keying::device::vector_scene::scene_json;
use crate::pqc::ml_dsa87_verify;

const SERVICE: &str = "tearleads.core.v1.UserDeviceStateService";
const SHELL: &str = r#"{"keyEnvelopes":null,"link":null,"sealedUserKeyring":null}"#;

fn text_at(json: &str, key: &str) -> String {
    let parsed = parse_canonical_json(json).unwrap();
    let value = parsed.as_object().unwrap().get(key).unwrap();
    value.as_str().unwrap().to_owned()
}

#[test]
fn envelopes_are_answered_in_canonical_order_with_the_hash_a_state_signs() {
    use normalize_user_key_envelopes_response::Outcome;
    let call = |json: &str| {
        let request = NormalizeUserKeyEnvelopesRequest {
            key_envelopes: Some(artifact(json)),
        };
        let response: NormalizeUserKeyEnvelopesResponse =
            rpc_call(&format!("{SERVICE}/NormalizeUserKeyEnvelopes"), &request).unwrap();
        response.outcome.unwrap()
    };
    let Outcome::Value(normalized) = call(&scene_json("bundles.1.keyEnvelopes")) else {
        panic!("expected envelopes");
    };
    let recipients: Vec<bool> = normalized
        .key_envelopes
        .iter()
        .map(|envelope| envelope.device_id.is_some())
        .collect();
    assert_eq!(recipients, [true, true, false]);
    assert_eq!(
        crate::encode_lower_hex(&normalized.hash),
        text_at(&scene_json("bundles.1.link.state"), "keyEnvelopesHash")
    );
    let Outcome::Refusal(refusal) = call("[]") else {
        panic!("expected a refusal");
    };
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::MissingDependency,
        "user key envelopes must include the recovery envelope",
    );
}

#[test]
fn a_keyring_is_answered_with_the_hash_a_state_signs() {
    use normalize_sealed_user_keyring_response::Outcome;
    let call = |json: &str| {
        let request = NormalizeSealedUserKeyringRequest {
            sealed_user_keyring: Some(artifact(json)),
        };
        let response: NormalizeSealedUserKeyringResponse =
            rpc_call(&format!("{SERVICE}/NormalizeSealedUserKeyring"), &request).unwrap();
        response.outcome.unwrap()
    };
    let Outcome::Value(normalized) = call(&scene_json("bundles.2.sealedUserKeyring")) else {
        panic!("expected a keyring");
    };
    assert_eq!(normalized.sealed_user_keyring.clone().unwrap().key_epoch, 2);
    assert_eq!(
        crate::encode_lower_hex(&normalized.hash),
        text_at(&scene_json("bundles.2.link.state"), "sealedUserKeyringHash")
    );
    let Outcome::Refusal(refusal) = call("null") else {
        panic!("expected a refusal");
    };
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::InvalidShape,
        "sealed user keyring must be a plain object",
    );
}

#[test]
fn a_bundle_is_normalized_from_its_parts_and_names_where_its_link_lists_each_device() {
    use normalize_user_device_state_bundle_response::Outcome;
    let link = scene_json("branches.pairTwo.bundle.link");
    let request = |link: tearleads_proto::v1::ArtifactJson| NormalizeUserDeviceStateBundleRequest {
        bundle: Some(artifact(SHELL)),
        link: Some(link),
        key_envelopes: Some(artifact(&scene_json(
            "branches.pairTwo.bundle.keyEnvelopes",
        ))),
        sealed_user_keyring: Some(artifact("null")),
    };
    let call = |request: &NormalizeUserDeviceStateBundleRequest| {
        let response: Result<NormalizeUserDeviceStateBundleResponse, _> = rpc_call(
            &format!("{SERVICE}/NormalizeUserDeviceStateBundle"),
            request,
        );
        response
    };
    let Some(Outcome::Value(normalized)) = call(&request(artifact(&link))).unwrap().outcome else {
        panic!("expected a bundle");
    };
    // The scene lists the added keys in canonical order already.
    let listed: Vec<u32> = normalized
        .added_device_keys
        .iter()
        .map(|keys| keys.listed_at)
        .collect();
    assert_eq!(listed, [0, 1]);
    assert_eq!(normalized.artifacts.clone().unwrap().key_envelopes.len(), 4);
    assert_eq!(
        normalized
            .signature
            .clone()
            .map(|signature| signature.len()),
        Some(6172)
    );

    // A signature with a lone surrogate is accepted, and left to the caller.
    let signature = text_at(
        &scene_json("branches.pairTwo.bundle.link.state"),
        "signature",
    );
    let noted = noted_artifact(
        &link.replace(&signature, "\u{fffd}"),
        &["state", "signature"],
        JsValueKind::IllFormedString,
        &[0xd800],
    );
    let Some(Outcome::Value(unanswered)) = call(&request(noted)).unwrap().outcome else {
        panic!("expected a bundle");
    };
    assert_eq!(unanswered.signature, None);

    let mut partless = request(artifact(&link));
    partless.key_envelopes = None;
    assert_malformed(&call(&partless).unwrap_err(), "key_envelopes is required");
}

#[test]
fn a_commitment_s_leading_bits_are_the_code_two_people_compare() {
    use format_device_pairing_sas_code_response::Outcome;
    let call = |commitment_hex: &str| {
        let request = FormatDevicePairingSasCodeRequest {
            commitment_hex: commitment_hex.to_owned(),
        };
        let response: FormatDevicePairingSasCodeResponse =
            rpc_call(&format!("{SERVICE}/FormatDevicePairingSasCode"), &request).unwrap();
        response.outcome
    };
    assert_eq!(
        call(&"ff".repeat(32)),
        Some(Outcome::Value("ZZZZ-ZZZZ".to_owned()))
    );
    assert!(matches!(call("ff"), Some(Outcome::Refusal(_))));
}

#[test]
fn a_pairing_request_of_the_right_sizes_names_its_self_signature() {
    use verify_device_pairing_request_response::Outcome;
    // The first vector of the pairing file is a signed request.
    let vector = include_str!("../keying/vectors/device/pairing.jsonl")
        .lines()
        .find(|line| line.starts_with('{'))
        .unwrap();
    let parsed = parse_canonical_json(vector).unwrap();
    let args = parsed.as_object().unwrap().get("args").unwrap();
    let signed = args.as_object().unwrap().get("request").unwrap();
    let call = |request: Option<tearleads_proto::v1::ArtifactJson>| {
        let response: Result<VerifyDevicePairingRequestResponse, _> = rpc_call(
            &format!("{SERVICE}/VerifyDevicePairingRequest"),
            &VerifyDevicePairingRequestRequest { request },
        );
        response
    };
    let response = call(Some(artifact(&signed.to_canonical_string()))).unwrap();
    assert_eq!(response.outcome, Some(Outcome::Value(true)));
    let [obligation] = response.obligations.as_slice() else {
        panic!("expected one obligation");
    };
    assert!(ml_dsa87_verify(
        &obligation.signature,
        &obligation.message,
        &obligation.public_key,
        &[],
    ));
    assert_malformed(&call(None).unwrap_err(), "request is required");
}
