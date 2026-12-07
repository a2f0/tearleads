//! What the vectors cannot hold: a signature that verifies, and the parts a
//! long list or path crosses in.

use tearleads_proto::v1 as proto;

use super::super::*;
use super::{checkpoint_vector, current_link, predecessor_links};
use crate::canonical::parse_canonical_json;
use crate::encode_lower_hex;
use crate::hash::sha256_bytes;
use crate::keying::vectors::replay;
use crate::keying::{
    Draft, JsValue, KeyingRefusalKind, KeyingResult, KeyingVerificationCode, Obligations,
    read_artifact, read_artifacts,
};
use crate::pqc::{ml_dsa87_keygen, ml_dsa87_sign, ml_dsa87_verify};

const BODY: &str = r#"{"action":"grant"}"#;
const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn artifact(json: &str) -> proto::ArtifactJson {
    proto::ArtifactJson {
        json: json.to_owned(),
        notes: Vec::new(),
    }
}

fn base64(bytes: &[u8]) -> String {
    let mut text = String::new();
    for chunk in bytes.chunks(3) {
        let group = chunk
            .iter()
            .chain([0, 0].iter())
            .take(3)
            .fold(0_u32, |group, byte| (group << 8) | u32::from(*byte));
        for position in 0..4 {
            let sextet = usize::try_from((group >> (18 - 6 * position)) & 63).unwrap();
            text.push(if position <= chunk.len() {
                char::from(ALPHABET[sextet])
            } else {
                '='
            });
        }
    }
    text
}

fn event_json(fingerprint: &str, signature: &str) -> String {
    let body_hash = encode_lower_hex(&access_event_body_hash(
        &parse_canonical_json(BODY).unwrap(),
    ));
    format!(
        r#"{{"version":1,"eventId":"event-1","eventType":"container.grant","objectKind":"container","objectId":"container-1","organizationId":"organization-1","previousManifestHash":null,"dependencyManifestHashes":[],"bodyHash":"{body_hash}","signerUserId":"user-1","signerDeviceId":"device-1","signerKeyFingerprint":"{fingerprint}","signedAt":"2026-04-25T12:00:00.000Z","signature":"{signature}"}}"#
    )
}

/// The one obligation of an event that verifies up to its signature, and the
/// event's hash.
fn obligation_of(
    event: &str,
    body: Option<&str>,
    key: &[u8],
) -> KeyingResult<(Vec<u8>, Vec<u8>, [u8; 32])> {
    let mut obligations = Obligations::new();
    let event_hash = match body {
        Some(body) => read_artifacts(
            [
                (Some(&artifact(event)), "event"),
                (Some(&artifact(body)), "body"),
            ],
            |[event, body]| {
                let verified = verify_signed_access_event(
                    AccessEventBody::Value(body),
                    event,
                    key,
                    &mut obligations,
                )?;
                assert!(verified.body.is_some());
                Ok(verified.event_hash)
            },
        ),
        None => read_artifact(Some(&artifact(event)), "event", |event| {
            let hash = access_event_body_hash(&parse_canonical_json(BODY).unwrap());
            let verified = verify_signed_access_event(
                AccessEventBody::Hash(hash),
                event,
                key,
                &mut obligations,
            )?;
            assert!(verified.body.is_none());
            Ok(verified.event_hash)
        }),
    }
    .unwrap()?;
    let [obligation] = obligations.as_slice() else {
        panic!("one signature to check");
    };
    assert_eq!(
        obligation.failure.kind,
        KeyingRefusalKind::Verification(KeyingVerificationCode::SignatureMismatch)
    );
    Ok((
        obligation.signature.clone(),
        obligation.message.clone(),
        event_hash,
    ))
}

#[test]
fn an_honest_events_obligation_is_the_signature_its_signer_made() {
    let (public_key, secret_key) = ml_dsa87_keygen(&[7; 32]).unwrap();
    let fingerprint = encode_lower_hex(&sha256_bytes(&public_key));
    let unsigned = format!("{}AA==", "A".repeat(6168));
    let (_, frame, _) = obligation_of(
        &event_json(&fingerprint, &unsigned),
        Some(BODY),
        &public_key,
    )
    .unwrap();
    assert!(
        String::from_utf8(frame.clone())
            .unwrap()
            .starts_with(r#"{"domain":"tearleads.keying.access-event-signing","payload":{"#)
    );

    let signature = ml_dsa87_sign(&frame, &secret_key, &[], &[], true).unwrap();
    let signed = event_json(&fingerprint, &base64(&signature));
    let (owed, message, event_hash) = obligation_of(&signed, Some(BODY), &public_key).unwrap();
    assert_eq!(owed, signature);
    assert_eq!(message, frame);
    assert!(ml_dsa87_verify(&owed, &message, &public_key, &[]));

    // The body's hash stands in for a body too long to cross.
    assert_eq!(
        obligation_of(&signed, None, &public_key).unwrap(),
        (signature.clone(), frame.clone(), event_hash)
    );

    // Another object is another frame, which the signature does not cover.
    let moved = signed.replace("container-1", "container-2");
    let (owed, message, _) = obligation_of(&moved, Some(BODY), &public_key).unwrap();
    assert_ne!(message, frame);
    assert!(!ml_dsa87_verify(&owed, &message, &public_key, &[]));

    // A refusal before the signature leaves nothing to check.
    let other_key = [1, 2, 3];
    let refusal = obligation_of(&signed, Some(BODY), &other_key).unwrap_err();
    assert_eq!(
        refusal.message,
        "access event signer fingerprint does not match signer public key"
    );
}

/// The checkpoint check run as a path too long to cross in one call is: one
/// verified manifest a part.
fn check_in_parts<'e>(
    current: &AccessManifestLink<'e>,
    local_checkpoint: JsValue<'_>,
    predecessors: &'e [AccessManifestLink<'e>],
) -> KeyingResult<()> {
    let mut resume = None;
    for part in predecessors.chunks(1) {
        let path = AccessManifestCheckpointPath {
            local_checkpoint,
            predecessors: part,
            resume,
            more: true,
        };
        match check_access_manifest_local_checkpoint(current, &path)? {
            // Nothing is left to check: no checkpoint, or the manifest is it.
            None => return Ok(()),
            next => resume = next,
        }
    }
    let path = AccessManifestCheckpointPath {
        local_checkpoint,
        predecessors: &[],
        resume,
        more: false,
    };
    check_access_manifest_local_checkpoint(current, &path).map(|resume| assert_eq!(resume, None))
}

#[test]
fn a_checkpoint_path_in_parts_answers_as_the_whole_path_does() {
    let ran = replay(
        include_str!("../../../vectors/container/access_checkpoints.jsonl"),
        |operation, args| {
            if operation != "verifyAccessManifestLocalCheckpoint" {
                return checkpoint_vector(operation, args);
            }
            let input = args.record("input");
            let predecessors = predecessor_links(input.get("checkpointPredecessors"));
            check_in_parts(
                &current_link(input.get("current")),
                input.get("localCheckpoint"),
                &predecessors,
            )?;
            Ok(true.into())
        },
    );
    assert!(ran > 300, "{ran} vectors ran");
}

#[test]
fn a_part_that_carries_nothing_is_not_an_answer() {
    let checkpoint = r#"{"objectKind":"container","objectId":"c","organizationId":"o","epoch":1,"manifestHash":"abababababababababababababababababababababababababababababababab"}"#;
    let current = AccessManifestLink {
        object_kind: Cited::Text("container"),
        object_id: Cited::Text("c"),
        organization_id: Cited::Text("o"),
        epoch: Some(3.0),
        manifest_hash: Cited::Text("x"),
        previous_manifest_hash: Cited::Text("y"),
    };
    let refusal = read_artifact(
        Some(&artifact(checkpoint)),
        "checkpoint",
        |local_checkpoint| {
            let path = AccessManifestCheckpointPath {
                local_checkpoint,
                predecessors: &[],
                resume: None,
                more: true,
            };
            check_access_manifest_local_checkpoint(&current, &path)
        },
    )
    .unwrap()
    .unwrap_err();
    assert_eq!(refusal.kind, KeyingRefusalKind::Error);

    // Nor is a path that resumes at or before its checkpoint: it would skip
    // what a manifest at the checkpoint's epoch is held to.
    for expected_epoch in [1.0, 0.0, 2.5, f64::INFINITY, f64::NAN] {
        let refusal = read_artifact(
            Some(&artifact(checkpoint)),
            "checkpoint",
            |local_checkpoint| {
                let path = AccessManifestCheckpointPath {
                    local_checkpoint,
                    predecessors: &[],
                    resume: Some(ChainResume {
                        expected_epoch,
                        expected_previous_manifest_hash: Cited::Text("y"),
                    }),
                    more: false,
                };
                check_access_manifest_local_checkpoint(&current, &path)
            },
        )
        .unwrap()
        .unwrap_err();
        assert_eq!(refusal.kind, KeyingRefusalKind::Error);
    }
}

fn head_json(principal_id: &str) -> String {
    format!(
        r#"{{"principalType":"group","principalId":"{principal_id}","version":1,"keyEpoch":1,"stateHash":"{hash}","keyFingerprint":"{hash}"}}"#,
        hash = "ab".repeat(32)
    )
}

fn heads_after(ids: &[&str], after: &str) -> KeyingResult<Vec<String>> {
    let json = format!(
        "[{}]",
        ids.iter()
            .map(|id| head_json(id))
            .collect::<Vec<_>>()
            .join(",")
    );
    let after = ReferencedPrincipalKey {
        principal_type: crate::keying::enums::ManagedPrincipalKind::Group,
        principal_id: after.into(),
    };
    read_artifact(Some(&artifact(&json)), "heads", |heads| {
        let heads = heads.as_array().unwrap();
        let heads = normalize_referenced_principal_heads_after(heads.iter(), Some(&after))?;
        Ok(heads
            .iter()
            .map(|head| head.principal_id.as_str().to_owned())
            .collect())
    })
    .unwrap()
}

#[test]
fn a_part_of_a_list_of_heads_is_held_to_the_head_before_it() {
    assert_eq!(heads_after(&["c", "b"], "a").unwrap(), ["b", "c"]);
    let repeated = heads_after(&["c", "b"], "b").unwrap_err();
    assert_eq!(
        repeated.kind,
        KeyingRefusalKind::Verification(KeyingVerificationCode::DuplicateEntry)
    );
    assert_eq!(
        repeated.message,
        "access manifest referencedPrincipalHeads contains a duplicate"
    );
    // A part out of its place is the caller's fault, not a verdict.
    assert_eq!(
        heads_after(&["c", "b"], "d").unwrap_err().kind,
        KeyingRefusalKind::Error
    );
    // The supplementary plane sorts below U+FFFF, by code unit.
    assert!(heads_after(&["\u{ffff}"], "\u{1f600}").is_ok());
    assert!(heads_after(&["\u{1f600}"], "\u{ffff}").is_err());
}

#[test]
fn a_detached_hash_is_the_hash_of_a_manifest_that_crossed_without_its_heads() {
    let hash = "ab".repeat(32);
    let manifest = |object_id: &str| {
        format!(
            r#"{{"version":1,"objectKind":"container","objectId":"{object_id}","organizationId":"o","epoch":1,"previousManifestHash":null,"eventHash":"{hash}","structuralHash":"{hash}","grantRoot":"{hash}","referencedPrincipalHeads":[],"referencedUserDeviceHeads":[],"keyTargetHash":"{hash}"}}"#
        )
    };
    let read = |json: &str, detached: Option<[u8; 32]>| {
        read_artifact(Some(&artifact(json)), "manifest", |manifest| {
            let heads = UserDeviceHeads::Normalized(Draft::Array(Vec::new()));
            let manifest = AccessManifest::normalize(manifest, heads)?;
            Ok(hash_access_manifest(manifest, detached)?.manifest_hash)
        })
        .unwrap()
    };
    let own = read(&manifest("c"), None).unwrap();
    assert_ne!(own, read(&manifest("d"), None).unwrap());
    assert_eq!(read(&manifest("c"), Some([9; 32])).unwrap(), [9; 32]);
}
