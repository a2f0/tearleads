//! The access verifiers held to the TypeScript they replace.
//!
//! Each test replays a vector file `@tearleads/crypto` recorded from
//! `keying/access` before these verifiers replaced it.

mod direct;

use super::*;
use crate::encode_lower_hex;
use crate::keying::vectors::{Arguments, replay};
use crate::keying::{Draft, JsRecord, JsValue, KeyingResult, Obligations};

fn hex<'t>(digest: [u8; 32]) -> Draft<'t> {
    encode_lower_hex(&digest).into()
}

fn decode_hex(hex: &str) -> Vec<u8> {
    let (pairs, _) = hex.as_bytes().as_chunks::<2>();
    pairs
        .iter()
        .map(|pair| u8::from_str_radix(core::str::from_utf8(pair).unwrap(), 16).unwrap())
        .collect()
}

/// A value of evidence, read as the adapter reads one.
fn cited(value: JsValue<'_>) -> Cited<'_> {
    if value.is_null() {
        return Cited::Null;
    }
    value.well_formed_str().map_or(Cited::Other, Cited::Text)
}

fn record(value: JsValue<'_>) -> JsRecord<'_> {
    value.as_record().expect("evidence must be an object")
}

fn hashed(manifest: JsValue<'_>) -> KeyingResult<HashedAccessManifest<'_>> {
    hash_access_manifest(AccessManifest::normalize(manifest)?, None)
}

/// A verified manifest's answer, as the vectors record one.
fn manifest_answer<'t>(hashed: &HashedAccessManifest<'t>) -> Draft<'t> {
    let manifest = &hashed.manifest;
    Draft::object([
        ("manifest", manifest.draft()),
        ("manifestHash", hex(hashed.manifest_hash)),
        (
            "checkpoint",
            Draft::object([
                ("objectKind", manifest.object_kind.as_str().into()),
                ("objectId", manifest.object_id.into()),
                ("organizationId", manifest.organization_id.into()),
                ("epoch", manifest.epoch.into()),
                ("manifestHash", hex(hashed.manifest_hash)),
            ]),
        ),
    ])
}

/// A manifest as the checkpoint check's caller describes it.
pub(super) fn current_link(value: JsValue<'_>) -> AccessManifestLink<'_> {
    let link = record(value);
    AccessManifestLink {
        object_kind: cited(link.get("objectKind")),
        object_id: cited(link.get("objectId")),
        organization_id: cited(link.get("organizationId")),
        epoch: link.get("epoch").as_number(),
        manifest_hash: cited(link.get("manifestHash")),
        previous_manifest_hash: cited(link.get("previousManifestHash")),
    }
}

/// The verified manifests of a path: each a checkpoint and the manifest it
/// follows.
pub(super) fn predecessor_links(value: JsValue<'_>) -> Vec<AccessManifestLink<'_>> {
    let Some(predecessors) = value.as_array() else {
        return Vec::new();
    };
    predecessors
        .iter()
        .map(|evidence| {
            let evidence = record(evidence);
            let checkpoint = record(evidence.get("checkpoint"));
            AccessManifestLink {
                object_kind: cited(checkpoint.get("objectKind")),
                object_id: cited(checkpoint.get("objectId")),
                organization_id: cited(checkpoint.get("organizationId")),
                epoch: checkpoint.get("epoch").as_number(),
                manifest_hash: cited(checkpoint.get("manifestHash")),
                previous_manifest_hash: cited(
                    record(evidence.get("manifest")).get("previousManifestHash"),
                ),
            }
        })
        .collect()
}

fn expectations(input: JsRecord<'_>) -> AccessManifestExpectations<'_> {
    let verified = record(input.get("event"));
    let event = record(verified.get("event"));
    let expected_object = input.get("expectedObject");
    let expected_previous = input.get("expectedPreviousManifestHash");
    AccessManifestExpectations {
        expected_manifest_hash: cited(input.get("expectedManifestHash")),
        event: AccessEventEvidence {
            event_hash: cited(verified.get("eventHash")),
            object_kind: cited(event.get("objectKind")),
            object_id: cited(event.get("objectId")),
            organization_id: cited(event.get("organizationId")),
            previous_manifest_hash: cited(event.get("previousManifestHash")),
        },
        expected_object: expected_object.is_truthy().then(|| {
            let expected = record(expected_object);
            ExpectedAccessObject {
                object_kind: cited(expected.get("objectKind")),
                object_id: cited(expected.get("objectId")),
            }
        }),
        expected_previous_manifest_hash: (!expected_previous.is_undefined())
            .then(|| cited(expected_previous)),
    }
}

fn event_vector<'t>(operation: &str, args: Arguments<'t>) -> KeyingResult<Draft<'t>> {
    match operation {
        "accessEventSigningInput" => {
            let event = UnsignedAccessEvent::normalize(args.value("event"))?;
            let frame = String::from_utf8(access_event_signing_bytes(&event)?).unwrap();
            Ok(Draft::object([
                ("event", event.draft()),
                ("frame", frame.into()),
            ]))
        }
        "accessEventHash" => {
            access_event_hash(&AccessEvent::normalize(args.value("event"))?).map(hex)
        }
        "verifySignedAccessEvent" => {
            let key = decode_hex(args.text("signerPublicKeyHex"));
            let mut obligations = Obligations::new();
            let verified = verify_signed_access_event(
                AccessEventBody::Value(args.value("body")),
                args.value("event"),
                &key,
                &mut obligations,
            )?;
            // The vectors' key is one no signature verifies under, so an event
            // that reaches its signature is recorded as refused there.
            let [obligation] = obligations.as_slice() else {
                panic!("an accepted event has one signature to check");
            };
            assert_eq!(obligation.public_key, key);
            assert_eq!(
                obligation.message,
                access_event_signing_bytes(&verified.event.unsigned)?
            );
            Err(obligation.failure.clone())
        }
        other => panic!("unknown operation {other}"),
    }
}

#[test]
fn access_events_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/container/access_event.jsonl"),
        event_vector,
    );
    assert!(ran > 400, "{ran} vectors ran");
}

#[test]
fn referenced_principal_heads_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/container/referenced_principal_heads.jsonl"),
        |operation, args| match operation {
            "normalizeReferencedPrincipalHead" => {
                normalize_referenced_principal_head(args.value("value")).map(|head| head.draft())
            }
            "normalizeReferencedPrincipalHeads" => {
                let values = args.value("values").as_array().expect("values");
                let heads = normalize_referenced_principal_heads(values.iter())?;
                Ok(Draft::Array(
                    heads.iter().map(ReferencedPrincipalHead::draft).collect(),
                ))
            }
            other => panic!("unknown operation {other}"),
        },
    );
    assert!(ran > 150, "{ran} vectors ran");
}

fn checkpoint_vector<'t>(operation: &str, args: Arguments<'t>) -> KeyingResult<Draft<'t>> {
    match operation {
        "normalizeIdentityStateHead" => {
            IdentityStateHead::normalize(args.value("value")).map(|head| head.draft())
        }
        "verifyIdentityStateCheckpoint" => {
            let input = args.record("input");
            let head = verify_identity_state_checkpoint(
                input.get("head"),
                input.get("localCheckpoint"),
                input.get("checkpointPredecessors"),
            )?;
            Ok(Draft::object([
                ("identityId", head.identity_id.into()),
                ("version", head.version.into()),
                ("stateHash", head.state_hash.into()),
                ("head", head.draft()),
                (
                    "checkpoint",
                    Draft::object([
                        ("identityId", head.identity_id.into()),
                        ("version", head.version.into()),
                        ("stateHash", head.state_hash.into()),
                    ]),
                ),
            ]))
        }
        "verifyAccessManifestLocalCheckpoint" => {
            let input = args.record("input");
            let predecessors = predecessor_links(input.get("checkpointPredecessors"));
            let path = AccessManifestCheckpointPath {
                local_checkpoint: input.get("localCheckpoint"),
                predecessors: &predecessors,
                resume: None,
                more: false,
            };
            let resume =
                check_access_manifest_local_checkpoint(&current_link(input.get("current")), &path)?;
            assert_eq!(resume, None);
            Ok(true.into())
        }
        other => panic!("unknown operation {other}"),
    }
}

#[test]
fn checkpoints_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/container/access_checkpoints.jsonl"),
        checkpoint_vector,
    );
    assert!(ran > 300, "{ran} vectors ran");
}

fn manifest_vector<'t>(operation: &str, args: Arguments<'t>) -> KeyingResult<Draft<'t>> {
    match operation {
        "accessManifestHash" => Ok(hex(hashed(args.value("manifest"))?.manifest_hash)),
        "verifyAccessManifestSnapshot" => {
            let input = args.record("input");
            let manifest = hashed(input.get("manifest"))?;
            verify_access_manifest_snapshot(&manifest, cited(input.get("expectedManifestHash")))?;
            Ok(manifest_answer(&manifest))
        }
        "verifyAccessManifest" => {
            let input = args.record("input");
            let manifest = hashed(input.get("manifest"))?;
            let predecessors = predecessor_links(input.get("checkpointPredecessors"));
            let path = AccessManifestCheckpointPath {
                local_checkpoint: input.get("localCheckpoint"),
                predecessors: &predecessors,
                resume: None,
                more: false,
            };
            verify_access_manifest(&manifest, &expectations(input), Some(&path))?;
            Ok(manifest_answer(&manifest))
        }
        other => panic!("unknown operation {other}"),
    }
}

#[test]
fn access_manifests_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/container/access_manifest.jsonl"),
        manifest_vector,
    );
    assert!(ran > 450, "{ran} vectors ran");
}
