//! `ContainerKeyingService`, the access RPCs, continued: event hashes and
//! signing input, identity heads, and a verified manifest.

use tearleads_proto::v1::{
    AccessEventHashRequest, AccessEventHashResponse, AccessEventSigningInputRequest,
    AccessEventSigningInputResponse, CitedText, JsValueKind, KeyingVerificationCode,
    NormalizeIdentityStateHeadRequest, NormalizeIdentityStateHeadResponse,
    VerifyIdentityStateCheckpointRequest, VerifyIdentityStateCheckpointResponse,
    access_manifest_source::UserDeviceHeadsSource, cited_text,
};

use super::{HASH, call, event_json, manifest_json, read_manifest, source};
use crate::encode_lower_hex;
use crate::handlers::testing::{
    artifact, assert_malformed, assert_verification_refusal, noted_artifact,
};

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
    let Some(HashOutcome::Refusal(refusal)) =
        hash_of_event(&event.replace(r#""version":1"#, r#""version":2"#)).outcome
    else {
        panic!("expected a refusal");
    };
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::InvalidDomain,
        "access event.version must be 1",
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

fn identity_head(version: u32, previous: Option<&str>) -> String {
    let previous = previous.map_or_else(|| "null".to_owned(), |hash| format!(r#""{hash}""#));
    format!(
        r#"{{"identityId":"identity-1","version":{version},"stateHash":"{HASH}","previousStateHash":{previous}}}"#
    )
}

#[test]
fn an_identity_head_is_normalized_and_refused_where_json_cannot_say_it() {
    use tearleads_proto::v1::normalize_identity_state_head_response::Outcome;
    let normalize = |head: Option<tearleads_proto::v1::ArtifactJson>| {
        call::<_, NormalizeIdentityStateHeadResponse>(
            "NormalizeIdentityStateHead",
            &NormalizeIdentityStateHeadRequest { head },
        )
    };
    let Some(Outcome::Value(head)) = normalize(Some(artifact(&identity_head(1, None))))
        .unwrap()
        .outcome
    else {
        panic!("expected a value");
    };
    assert_eq!(head.previous_state_hash, None);
    let noted = noted_artifact(
        &identity_head(1, None).replace("identity-1", "i\u{fffd}"),
        &["identityId"],
        JsValueKind::IllFormedString,
        &[0x69, 0xd800],
    );
    let Some(Outcome::Refusal(refusal)) = normalize(Some(noted)).unwrap().outcome else {
        panic!("expected a refusal");
    };
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::InvalidShape,
        "payload.identityId must be well-formed Unicode",
    );
    assert_malformed(&normalize(None).unwrap_err(), "head is required");
}

#[test]
fn an_identity_head_ahead_of_its_checkpoint_is_pending_without_its_predecessors() {
    use tearleads_proto::v1::verify_identity_state_checkpoint_response::Outcome;
    let checkpoint = format!(r#"{{"identityId":"identity-1","version":1,"stateHash":"{HASH}"}}"#);
    let verify = |head: &str, checkpoint: &str, predecessors: Option<&str>| {
        call::<_, VerifyIdentityStateCheckpointResponse>(
            "VerifyIdentityStateCheckpoint",
            &VerifyIdentityStateCheckpointRequest {
                head: Some(artifact(head)),
                local_checkpoint: Some(artifact(checkpoint)),
                checkpoint_predecessors: predecessors.map(artifact),
            },
        )
        .unwrap()
    };
    let next = identity_head(2, Some(HASH));
    // With its predecessors, of which there are none, the next head is held.
    let held = verify(&next, &checkpoint, Some("[]"));
    assert!(matches!(held.outcome, Some(Outcome::Value(_))));
    assert!(!held.chain_pending);
    // Without them it is pending, whatever they would have said.
    let pending = verify(&next, &checkpoint, None);
    assert!(matches!(pending.outcome, Some(Outcome::Value(_))));
    assert!(pending.chain_pending);
    // What the head and checkpoint decide alone is decided either way.
    for predecessors in [None, Some("[]")] {
        let same = verify(&identity_head(1, None), &checkpoint, predecessors);
        assert!(matches!(same.outcome, Some(Outcome::Value(_))));
        assert!(!same.chain_pending);
        let none = verify(&next, "null", predecessors);
        assert!(matches!(none.outcome, Some(Outcome::Value(_))));
        assert!(!none.chain_pending);
        let older = checkpoint.replace(r#""version":1"#, r#""version":3"#);
        let refused = verify(&next, &older, predecessors);
        assert!(!refused.chain_pending);
        let Some(Outcome::Refusal(refusal)) = refused.outcome else {
            panic!("expected a refusal");
        };
        assert_verification_refusal(
            &refusal,
            KeyingVerificationCode::Rollback,
            "identity state head is older than the local checkpoint",
        );
    }
    let stale = verify(&identity_head(3, Some(HASH)), &checkpoint, Some("[]"));
    let Some(Outcome::Refusal(refusal)) = stale.outcome else {
        panic!("expected a refusal");
    };
    assert_eq!(
        refusal.code,
        i32::from(KeyingVerificationCode::StalePredecessor)
    );
}

#[test]
fn a_manifest_that_is_what_its_caller_expects_is_verified() {
    use tearleads_proto::v1::read_access_manifest_response::Outcome as ReadOutcome;
    use tearleads_proto::v1::verify_access_manifest_response::Outcome;
    use tearleads_proto::v1::{
        AccessEventEvidence, VerifyAccessManifestRequest, VerifyAccessManifestResponse,
    };
    let heads = || Some(UserDeviceHeadsSource::UserDeviceHeads(artifact("[]")));
    let manifest = manifest_json(HASH);
    let Some(ReadOutcome::Value(read)) = read_manifest(Some(source(&manifest, heads())), None)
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
        source: Some(source(&manifest, heads())),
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
    let Some(Outcome::Refusal(refusal)) = refused.outcome else {
        panic!("expected a refusal");
    };
    assert_verification_refusal(
        &refusal,
        KeyingVerificationCode::HashMismatch,
        "access manifest event hash does not match verified event",
    );
    let unsourced = call::<_, VerifyAccessManifestResponse>(
        "VerifyAccessManifest",
        &VerifyAccessManifestRequest::default(),
    );
    assert_malformed(&unsourced.unwrap_err(), "source is required");
}
