//! The document access verifiers held to the TypeScript they replace.
//!
//! Each test replays a vector file `@tearleads/crypto` recorded from
//! `keying/documentAccess` before these verifiers replaced it.

use super::*;
use crate::encode_lower_hex;
use crate::keying::container::access::{
    AccessManifest, AccessManifestCheckpointPath, Cited, HashedAccessManifest,
    check_access_manifest_local_checkpoint, hash_access_manifest, verify_access_manifest_snapshot,
};
use crate::keying::container::grants::received_manifest;
use crate::keying::vectors::{Arguments, replay};
use crate::keying::{Draft, JsValue, KeyingResult, Obligations};

fn hex<'t>(digest: [u8; 32]) -> Draft<'t> {
    encode_lower_hex(&digest).into()
}

/// A value of evidence, read as the adapter reads one.
fn cited(value: JsValue<'_>) -> Cited<'_> {
    if value.is_null() {
        return Cited::Null;
    }
    value.well_formed_str().map_or(Cited::Other, Cited::Text)
}

/// The manifest a state derives, as `deriveDocumentLinkSetManifest` returns
/// it.
fn manifest_draft<'t>(derived: &DerivedDocumentLinkSetManifest<'t>) -> Draft<'t> {
    let state = &derived.state;
    Draft::object([
        ("version", 1_u32.into()),
        ("objectKind", "document".into()),
        ("objectId", state.document_id.into()),
        ("organizationId", state.organization_id.into()),
        ("epoch", state.epoch.into()),
        ("previousManifestHash", state.previous_manifest_hash.into()),
        ("eventHash", state.event_hash.into()),
        ("structuralHash", derived.structural_hash.clone().into()),
        ("grantRoot", derived.grant_root.clone().into()),
        ("referencedPrincipalHeads", Draft::Array(Vec::new())),
        ("referencedUserDeviceHeads", Draft::Array(Vec::new())),
        ("keyTargetHash", derived.key_target_hash.clone().into()),
    ])
}

/// `accessManifestCheckpointFromManifest`.
fn checkpoint_draft<'t>(manifest: &AccessManifest<'t>, manifest_hash: &str) -> Draft<'t> {
    Draft::object([
        ("objectKind", manifest.object_kind.as_str().into()),
        ("objectId", manifest.object_id.into()),
        ("organizationId", manifest.organization_id.into()),
        ("epoch", manifest.epoch.into()),
        ("manifestHash", manifest_hash.to_owned().into()),
    ])
}

/// What a verified link set answers with: its manifest, hash, state, and
/// checkpoint.
fn verified_draft<'t>(
    manifest: Draft<'t>,
    hashed: &HashedAccessManifest<'t>,
    state: &DocumentLinkSetManifestState<'t>,
) -> Draft<'t> {
    let manifest_hash = encode_lower_hex(&hashed.manifest_hash);
    Draft::object([
        ("manifest", manifest),
        ("manifestHash", manifest_hash.clone().into()),
        ("state", state.draft()),
        (
            "checkpoint",
            checkpoint_draft(&hashed.manifest, &manifest_hash),
        ),
    ])
}

#[test]
fn event_bodies_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/document/document_access_body.jsonl"),
        |operation, args| match operation {
            "normalizeDocumentAccessEventBody" => {
                Ok(DocumentAccessEventBody::normalize(args.value("body"))?.draft())
            }
            "normalizeAttachmentAccessEventBody" => {
                Ok(AttachmentAccessEventBody::normalize(args.value("body"))?.draft())
            }
            "normalizeDocumentPurgeAccessEventBody" => {
                Ok(DocumentPurgeAccessEventBody::normalize(args.value("body"))?.draft())
            }
            other => panic!("unknown operation {other}"),
        },
    );
    assert!(ran > 900, "{ran} vectors ran");
}

/// `verifyDocumentLinkSetSnapshot` for a vector's `input`.
fn verify_snapshot(args: Arguments<'_>) -> KeyingResult<Draft<'_>> {
    let input = args.record("input");
    let expected = cited(input.get("expectedManifestHash"));
    let derived = derive_document_link_set_snapshot(input.get("state"), expected)?;
    let received = hash_access_manifest(received_manifest(input.get("manifest"))?, None)?;
    verify_access_manifest_snapshot(&received, expected)?;
    let manifest_hash = encode_lower_hex(&received.manifest_hash);
    check_access_manifest_local_checkpoint(
        &received.link(&manifest_hash),
        &AccessManifestCheckpointPath {
            local_checkpoint: input.get("localCheckpoint"),
            predecessors: &[],
            resume: None,
            more: false,
        },
    )?;
    Ok(verified_draft(
        received.manifest.draft(),
        &received,
        &derived.state,
    ))
}

#[test]
fn link_sets_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/document/document_link_set.jsonl"),
        |operation, args| match operation {
            "deriveDocumentLinkSetManifest" => {
                let state = DocumentLinkSetManifestState::normalize(args.value("state"))?;
                Ok(manifest_draft(&state.derive()?))
            }
            "documentLinkSetStructuralHash" => {
                document_link_set_structural_hash(args.value("structural")).map(hex)
            }
            "documentLinkSetGrantRoot" => Ok(hex(document_link_set_grant_root())),
            "documentLinkSetKeyTargetHash" => Ok(hex(document_link_set_key_target_hash())),
            "verifyDocumentLinkSetSnapshot" => verify_snapshot(args),
            other => panic!("unknown operation {other}"),
        },
    );
    assert!(ran > 390, "{ran} vectors ran");
}

#[test]
fn link_set_manifests_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/document/document_link_set_manifest.jsonl"),
        |operation, args| {
            assert_eq!(operation, "verifyDocumentLinkSetManifest");
            let crossing = args.record("crossing");
            let checkpoint = AccessManifestCheckpointPath {
                local_checkpoint: crossing.get("localCheckpoint"),
                predecessors: &[],
                resume: None,
                more: false,
            };
            let verified = verify_document_link_set_manifest(&DocumentLinkSetManifestInput {
                body: crossing.get("body"),
                evidence: crossing.get("evidence"),
                paths: crossing.get("evidence"),
                path_hashes: crossing.get(""),
                expected_manifest_hash: cited(crossing.get("expectedManifestHash")),
                manifest: ReceivedManifest::Whole(crossing.get("manifest")),
                checkpoint: Some(&checkpoint),
            })?;
            let derived = verified.derived;
            let manifest = manifest_draft(&derived);
            let hashed = hash_access_manifest(derived.manifest(), None)?;
            assert_eq!(hashed.manifest_hash, verified.manifest_hash);
            let manifest_hash = encode_lower_hex(&hashed.manifest_hash);
            Ok(Draft::object([
                ("manifest", manifest),
                ("manifestHash", manifest_hash.clone().into()),
                ("state", derived.state.draft()),
                (
                    "checkpoint",
                    Draft::object([
                        ("objectKind", "document".into()),
                        ("objectId", derived.state.document_id.into()),
                        ("organizationId", derived.state.organization_id.into()),
                        ("epoch", derived.state.epoch.into()),
                        ("manifestHash", manifest_hash.into()),
                    ]),
                ),
            ]))
        },
    );
    assert!(ran > 70, "{ran} vectors ran");
}

/// An attachment verifier's answer for a vector, with every signature said
/// to verify or said not to, as the vector says.
fn verify_attachment(args: Arguments<'_>) -> KeyingResult<Draft<'_>> {
    let input = args.record("input");
    let key = vec![u8::try_from(args.count("signerPublicKeyFill")).unwrap(); 2592];
    let mut obligations = Obligations::new();
    let answer = verify_attachment_event(
        &AttachmentEventInput {
            event: input.get("event"),
            body: input.get("body"),
            signer_public_key: &key,
            evidence: args.value("crossing"),
            paths: args.value("crossing"),
            path_hashes: args.value(""),
        },
        &mut obligations,
    );
    let signatures_hold = matches!(
        args.value("signatures").classify(),
        crate::keying::JsType::Bool(true)
    );
    if let (false, Some(obligation)) = (signatures_hold, obligations.as_slice().first()) {
        assert_eq!(obligation.public_key, key);
        return Err(obligation.failure.clone());
    }
    let VerifiedAttachmentEvent { event, body } = answer?;
    assert_eq!(obligations.as_slice().len(), 1);
    Ok(Draft::object([
        ("bindingId", body.binding_id.into()),
        ("blobId", body.blob_id.into()),
        ("documentId", body.document_id.into()),
        ("slotId", body.slot_id.into()),
        ("documentManifestHash", body.document_manifest_hash.into()),
        (
            "event",
            Draft::object([
                ("event", event.event.draft()),
                ("body", event.body.into()),
                ("eventHash", hex(event.event_hash)),
            ]),
        ),
        ("body", body.draft()),
    ]))
}

#[test]
fn attachment_events_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/document/document_attachment_event.jsonl"),
        |operation, args| {
            let for_bind = args
                .record("crossing")
                .get("kind")
                .well_formed_str()
                .is_some_and(|kind| kind == "attachment.bind");
            match operation {
                "verifyAttachmentBindingEvent" => assert!(for_bind),
                "verifyAttachmentDetachEvent" => assert!(!for_bind),
                other => panic!("unknown operation {other}"),
            }
            verify_attachment(args)
        },
    );
    assert!(ran > 50, "{ran} vectors ran");
}

#[test]
fn purge_events_answer_as_the_typescript_did() {
    let ran = replay(
        include_str!("../../vectors/document/document_purge.jsonl"),
        |operation, args| {
            assert_eq!(operation, "verifyDocumentPurgeEvent");
            let crossing = args.record("crossing");
            verify_document_purge_event(crossing.get("body"), crossing.get("evidence"))?;
            Ok(true.into())
        },
    );
    assert!(ran > 35, "{ran} vectors ran");
}
