use tearleads_proto::v1::{ErrorCode, KeyingRefusal, KeyingVerificationCode as WireCode};

use super::*;
use crate::encode_lower_hex;
use crate::handlers::testing::rpc_call;

const DOMAIN: &str = "tearleads.keying.access-event-body";
const FRAME: &str =
    "{\"domain\":\"tearleads.keying.access-event-body\",\"payload\":{\"a\":[1,2],\"b\":null}}";

fn refused(refusal: &KeyingRefusal, code: WireCode, message: &str) {
    assert_eq!(refusal.code, i32::from(code));
    assert_eq!(refusal.message, message);
}

#[test]
fn canonicalize_json_returns_canonical_json_or_a_refusal() {
    let call = |json: &str| -> CanonicalizeJsonResponse {
        rpc_call(
            "tearleads.core.v1.CanonicalService/CanonicalizeJson",
            &CanonicalizeJsonRequest {
                json: json.to_owned(),
            },
        )
        .unwrap()
    };
    assert_eq!(
        call(" { \"b\" : null , \"a\" : [ 1.0 , 2e0 ] } ").outcome,
        Some(canonicalize_json_response::Outcome::CanonicalJson(
            "{\"a\":[1,2],\"b\":null}".to_owned()
        ))
    );
    for (json, message) in [
        (
            "{\"a\":1,\"a\":2}",
            "canonical JSON repeats a property name",
        ),
        ("[-0]", "canonical JSON contains negative zero"),
        ("\"\\ud800\"", "canonical JSON must be well-formed Unicode"),
        ("[1,]", "canonical JSON is malformed at byte 3"),
    ] {
        match call(json).outcome {
            Some(canonicalize_json_response::Outcome::Refusal(refusal)) => {
                refused(&refusal, WireCode::InvalidShape, message);
            }
            other => panic!("expected a refusal for {json}, got {other:?}"),
        }
    }
}

#[test]
fn keying_domain_frame_and_hash_cover_the_same_canonical_frame() {
    let json = "{\"b\":null,\"a\":[1,2]}";
    let frame: KeyingDomainFrameResponse = rpc_call(
        "tearleads.core.v1.CanonicalService/KeyingDomainFrame",
        &KeyingDomainFrameRequest {
            domain: DOMAIN.to_owned(),
            json: json.to_owned(),
        },
    )
    .unwrap();
    assert_eq!(
        frame.outcome,
        Some(keying_domain_frame_response::Outcome::Frame(
            FRAME.as_bytes().to_vec()
        ))
    );

    let hash: KeyingDomainHashResponse = rpc_call(
        "tearleads.core.v1.CanonicalService/KeyingDomainHash",
        &KeyingDomainHashRequest {
            domain: DOMAIN.to_owned(),
            json: json.to_owned(),
        },
    )
    .unwrap();
    match hash.outcome {
        Some(keying_domain_hash_response::Outcome::Digest(digest)) => assert_eq!(
            encode_lower_hex(&digest),
            encode_lower_hex(&crate::hash::sha256_bytes(FRAME.as_bytes()))
        ),
        other => panic!("expected a digest, got {other:?}"),
    }
}

#[test]
fn keying_domain_frame_and_hash_refuse_an_unlisted_domain_and_a_bad_payload() {
    for (domain, json, code, message) in [
        (
            "tearleads.keying.made-up",
            "{}",
            WireCode::InvalidDomain,
            "keying hash domain is not one the core lists",
        ),
        (
            "",
            "{}",
            WireCode::InvalidDomain,
            "keying hash domain is not one the core lists",
        ),
        (
            DOMAIN,
            "{\"a\":-0}",
            WireCode::InvalidShape,
            "canonical JSON contains negative zero",
        ),
        (
            DOMAIN,
            "",
            WireCode::InvalidShape,
            "canonical JSON is malformed at byte 0",
        ),
    ] {
        let frame: KeyingDomainFrameResponse = rpc_call(
            "tearleads.core.v1.CanonicalService/KeyingDomainFrame",
            &KeyingDomainFrameRequest {
                domain: domain.to_owned(),
                json: json.to_owned(),
            },
        )
        .unwrap();
        match frame.outcome {
            Some(keying_domain_frame_response::Outcome::Refusal(refusal)) => {
                refused(&refusal, code, message);
            }
            other => panic!("expected a refusal, got {other:?}"),
        }
        let hash: KeyingDomainHashResponse = rpc_call(
            "tearleads.core.v1.CanonicalService/KeyingDomainHash",
            &KeyingDomainHashRequest {
                domain: domain.to_owned(),
                json: json.to_owned(),
            },
        )
        .unwrap();
        match hash.outcome {
            Some(keying_domain_hash_response::Outcome::Refusal(refusal)) => {
                refused(&refusal, code, message);
            }
            other => panic!("expected a refusal, got {other:?}"),
        }
    }
}

#[test]
fn list_keying_hash_domains_returns_every_domain_in_declaration_order() {
    let listed: ListKeyingHashDomainsResponse = rpc_call(
        "tearleads.core.v1.CanonicalService/ListKeyingHashDomains",
        &ListKeyingHashDomainsRequest {},
    )
    .unwrap();
    assert_eq!(listed.domains.len(), 38);
    assert_eq!(
        listed.domains.first().map(String::as_str),
        Some("tearleads.document.content-record-ciphertext")
    );
    assert_eq!(
        listed.domains.last().map(String::as_str),
        Some("tearleads.keying.write-header")
    );
    assert!(listed.domains.iter().any(|domain| domain == DOMAIN));
}

#[test]
fn check_signed_name_accepts_or_refuses_with_the_label() {
    let call = |name: &str, max_length: u32| -> CheckSignedNameResponse {
        rpc_call(
            "tearleads.core.v1.CanonicalService/CheckSignedName",
            &CheckSignedNameRequest {
                name: name.to_owned(),
                max_length,
                label: "write header.writerDeviceId".to_owned(),
            },
        )
        .unwrap()
    };
    assert_eq!(call("laptop", 128).refusal, None);
    assert_eq!(call("laptop", u32::MAX).refusal, None);
    refused(
        &call("laptop", 5).refusal.unwrap(),
        WireCode::InvalidShape,
        "write header.writerDeviceId may be at most 5 characters",
    );
    refused(
        &call("lap\u{0}top", 128).refusal.unwrap(),
        WireCode::InvalidShape,
        "write header.writerDeviceId may not hold a control character",
    );
    refused(
        &call("", 128).refusal.unwrap(),
        WireCode::InvalidShape,
        "write header.writerDeviceId must be a string",
    );
}

#[test]
fn artifact_signer_methods_name_parse_and_compare_device_signers() {
    let device_id = "11111111-1111-4111-8111-111111111111";
    let state_hash = "a".repeat(64);
    let named: DeviceSignerNameResponse = rpc_call(
        "tearleads.core.v1.CanonicalService/DeviceSignerName",
        &DeviceSignerNameRequest {
            device_id: device_id.to_owned(),
            state_hash: state_hash.clone(),
        },
    )
    .unwrap();
    assert_eq!(named.name, format!("device:{device_id}:{state_hash}"));
    let unnamed: DeviceSignerNameResponse = rpc_call(
        "tearleads.core.v1.CanonicalService/DeviceSignerName",
        &DeviceSignerNameRequest {
            device_id: "laptop".to_owned(),
            state_hash: state_hash.clone(),
        },
    )
    .unwrap();
    assert_eq!(unnamed.name, "");

    let parse = |device_name: &str| -> ParseArtifactSignerResponse {
        rpc_call(
            "tearleads.core.v1.CanonicalService/ParseArtifactSigner",
            &ParseArtifactSignerRequest {
                device_name: device_name.to_owned(),
            },
        )
        .unwrap()
    };
    assert_eq!(
        parse(&named.name).device,
        Some(ArtifactSignerDevice {
            device_id: device_id.to_owned(),
            state_hash: state_hash.clone(),
        })
    );
    assert_eq!(parse("laptop").device, None);
    assert_eq!(parse(&format!("{}\n", named.name)).device, None);

    let same = |left: &str, right: &str| -> bool {
        let response: SameArtifactSignerResponse = rpc_call(
            "tearleads.core.v1.CanonicalService/SameArtifactSigner",
            &SameArtifactSignerRequest {
                left: left.to_owned(),
                right: right.to_owned(),
            },
        )
        .unwrap();
        response.same
    };
    assert!(same("root", "laptop"));
    assert!(same(&named.name, &named.name));
    assert!(!same(&named.name, "root"));
}

#[test]
fn a_json_field_that_is_not_utf8_is_a_decode_error_not_a_refusal() {
    // Field 1, length-delimited, two bytes that are not UTF-8.
    let envelope = tearleads_proto::v1::RpcRequest {
        method: "tearleads.core.v1.CanonicalService/CanonicalizeJson".to_owned(),
        payload: vec![0x0a, 0x02, 0xff, 0xfe],
    };
    let response = crate::dispatch_request(&envelope);
    match &response.result {
        Some(tearleads_proto::v1::rpc_response::Result::Error(error)) => {
            assert_eq!(error.code, i32::from(ErrorCode::DecodeError));
        }
        other => panic!("expected a decode error, got {other:?}"),
    }
}
