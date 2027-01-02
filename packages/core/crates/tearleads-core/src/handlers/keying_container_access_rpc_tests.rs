//! `ContainerKeyingService`, the access RPCs, continued: event hashes and
//! signing input, and a verified manifest.

use tearleads_proto::v1::{
    AccessEventHashRequest, AccessEventHashResponse, AccessEventSigningInputRequest,
    AccessEventSigningInputResponse, CitedText, KeyingVerificationCode, cited_text,
};

use super::{HASH, call, event_json, manifest_json, read_manifest, source};
use crate::encode_lower_hex;
use crate::handlers::testing::{artifact, assert_malformed, assert_refused};

fn hash_of_event(event: &str) -> AccessEventHashResponse {
    call(
        "AccessEventHash",
        &AccessEventHashRequest {
            event: Some(artifact(event)),
        },
    )
    .unwrap()
}

#[test]
fn an_event_is_hashed_and_its_signing_input_answered() {
    use tearleads_proto::v1::access_event_hash_response::Outcome as HashOutcome;
    use tearleads_proto::v1::access_event_signing_input_response::Outcome as InputOutcome;
    let event = event_json(HASH);
    let Some(HashOutcome::Digest(digest)) = hash_of_event(&event).outcome else {
        panic!("expected a digest");
    };
    assert_eq!(digest.len(), 32);
    assert_refused!(
        hash_of_event(&event.replace(r#""version":1"#, r#""version":2"#)).outcome,
        HashOutcome::Refusal,
        KeyingVerificationCode::InvalidDomain,
        "access event.version must be 1"
    );
    let unread = call::<_, AccessEventHashResponse>(
        "AccessEventHash",
        &AccessEventHashRequest { event: None },
    );
    assert_malformed(&unread.unwrap_err(), "event is required");

    // A signed event is not one to sign; one without its signature is.
    let sign = |event: Option<&str>| {
        call::<_, AccessEventSigningInputResponse>(
            "AccessEventSigningInput",
            &AccessEventSigningInputRequest {
                event: event.map(artifact),
            },
        )
    };
    let Some(InputOutcome::Refusal(refusal)) = sign(Some(&event)).unwrap().outcome else {
        panic!("expected a refusal");
    };
    assert_eq!(
        refusal.code,
        i32::from(KeyingVerificationCode::InvalidShape)
    );
    let (unsigned, _) = event.split_once(r#","signature""#).unwrap();
    let Some(InputOutcome::Value(input)) = sign(Some(&format!("{unsigned}}}"))).unwrap().outcome
    else {
        panic!("expected a value");
    };
    assert!(
        input
            .signing_bytes
            .starts_with(br#"{"domain":"tearleads.keying.access-event-signing","payload":{"#)
    );
    assert_eq!(input.event.unwrap().signature, "");
    assert_malformed(&sign(None).unwrap_err(), "event is required");
}

#[test]
fn a_manifest_that_is_what_its_caller_expects_is_verified() {
    use tearleads_proto::v1::read_access_manifest_response::Outcome as ReadOutcome;
    use tearleads_proto::v1::verify_access_manifest_response::Outcome;
    use tearleads_proto::v1::{
        AccessEventEvidence, VerifyAccessManifestRequest, VerifyAccessManifestResponse,
    };
    let manifest = manifest_json(HASH);
    let Some(ReadOutcome::Value(read)) = read_manifest(Some(source(&manifest)), None)
        .unwrap()
        .outcome
    else {
        panic!("expected a value");
    };
    let text = |text: &str| {
        Some(CitedText {
            value: Some(cited_text::Value::Text(text.to_owned())),
        })
    };
    let request = |event_hash: &str| VerifyAccessManifestRequest {
        source: Some(source(&manifest)),
        expected_manifest_hash: text(&encode_lower_hex(&read.manifest_hash)),
        event: Some(AccessEventEvidence {
            event_hash: text(event_hash),
            object_kind: text("container"),
            object_id: text("container-1"),
            organization_id: text("organization-1"),
            previous_manifest_hash: Some(CitedText {
                value: Some(cited_text::Value::Null(true)),
            }),
        }),
        ..VerifyAccessManifestRequest::default()
    };
    let verified: VerifyAccessManifestResponse =
        call("VerifyAccessManifest", &request(HASH)).unwrap();
    let Some(Outcome::Value(value)) = verified.outcome else {
        panic!("expected a value");
    };
    assert_eq!(value.manifest_hash, read.manifest_hash);
    let other = "cd".repeat(32);
    let refused: VerifyAccessManifestResponse =
        call("VerifyAccessManifest", &request(&other)).unwrap();
    assert_refused!(
        refused.outcome,
        Outcome::Refusal,
        KeyingVerificationCode::HashMismatch,
        "access manifest event hash does not match verified event"
    );
    let unsourced = call::<_, VerifyAccessManifestResponse>(
        "VerifyAccessManifest",
        &VerifyAccessManifestRequest::default(),
    );
    assert_malformed(&unsourced.unwrap_err(), "source is required");
}
