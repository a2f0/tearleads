//! Runtime protobuf attribution tests for `"authored"` / `"relayed"` spans
//! and `own_device_labels` hydration on `ListDocumentAttribution` and
//! `InspectDocumentBlame` (`#4643` Phase 2b).

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, IncomingAttributionSpan, IncomingAttributionUpdate,
    TransparencyProofCoords, VerifiedPeerAuthor, replace_document_verified_attribution,
};
use tearleads_client::repos::own_device_labels::{OwnDeviceLabelRecord, replace_own_device_labels};
use tearleads_engine::editing::DOCUMENTS_APP_KIND;
use tearleads_proto::engine::v1::{
    InspectDocumentBlameRequest, InspectDocumentBlameResponse, InspectDocumentHistoryRequest,
    InspectDocumentHistoryResponse, ListDocumentAttributionRequest,
    ListDocumentAttributionResponse, SaveDocumentRequest, SaveDocumentResponse, SyncInitRequest,
    SyncInitResponse,
};

use crate::host_bridge::HostStoragePort;
use crate::tests_proto_containers::TestRes;
use crate::tests_proto_dispatch::ProtoHarness;
use crate::tests_proto_slices::upsert_slice_folder;

fn seed_relayed_span(
    h: &ProtoHarness,
    update_id: &str,
    peer_id: &str,
    uploader_user: &str,
    uploader_dev: &str,
    uploader_fp: &str,
    author_dev: &str,
) -> TestRes<()> {
    let mut storage = HostStoragePort::new(&h.host);
    let _ = replace_document_verified_attribution(
        &mut storage,
        DOCUMENTS_APP_KIND,
        "relayed-note-1",
        &[IncomingAttributionUpdate {
            update_id: update_id.to_owned(),
            writer_user_id: uploader_user.to_owned(),
            writer_device_id: uploader_dev.to_owned(),
            writer_key_fingerprint: uploader_fp.to_owned(),
            authority_kind: AttributionAuthorityKind::Direct,
            signed_at: "2026-04-12T10:00:00Z".to_owned(),
            server_created_at: "2026-04-12T10:00:01Z".to_owned(),
            transparency: TransparencyProofCoords::default(),
            spans: vec![IncomingAttributionSpan {
                peer_id: peer_id.to_owned(),
                start_counter: 0,
                end_counter: 100,
                peer_author: Some(VerifiedPeerAuthor {
                    author_user_id: "user-alice".to_owned(),
                    author_device_id: author_dev.to_owned(),
                    author_key_fingerprint: "fp-alice".to_owned(),
                    authority_kind: AttributionAuthorityKind::Relayed,
                }),
            }],
        }],
    )?;
    Ok(())
}

fn setup_relayed_note_fixture() -> TestRes<(ProtoHarness, String)> {
    let mut h = ProtoHarness::open_migrated()?;
    upsert_slice_folder(&mut h)?;
    let _: SyncInitResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &SyncInitRequest {
            api_origin: "https://api.example".to_owned(),
            app_kind: Some("documents".to_owned()),
            user_id: "user-alice".to_owned(),
            device_id: "11111111-1111-4111-8111-111111111111".to_owned(),
        },
    )?;
    let mut save = SaveDocumentRequest::default();
    save.local_id = "relayed-note-1".to_owned();
    save.container_id = Some("ctr-slice-1".to_owned());
    save.document_kind = Some("note".to_owned());
    save.runtime_peer_seed = "seed-relayed-1".to_owned();
    save.text = Some("Authored by Alice offline".to_owned());
    let _: SaveDocumentResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &save,
    )?;
    let mut hist_req = InspectDocumentHistoryRequest::default();
    hist_req.local_id = "relayed-note-1".to_owned();
    let history: InspectDocumentHistoryResponse = h.call(
        "tearleads.engine.v1.EngineDocumentSessionService/InspectDocumentHistory",
        &hist_req,
    )?;
    let mut storage = HostStoragePort::new(&h.host);
    replace_own_device_labels(
        &mut storage,
        "https://api.example",
        "user-alice",
        &[
            OwnDeviceLabelRecord {
                identity_trust_domain: "https://api.example".to_owned(),
                user_id: "user-alice".to_owned(),
                device_id: "11111111-1111-4111-8111-111111111111".to_owned(),
                label: Some("MacBook Pro".to_owned()),
                descriptor_json: None,
                updated_at: "2026-04-12T10:00:00Z".to_owned(),
            },
            OwnDeviceLabelRecord {
                identity_trust_domain: "https://api.example".to_owned(),
                user_id: "user-alice".to_owned(),
                device_id: "22222222-2222-4222-8222-222222222222".to_owned(),
                label: None,
                descriptor_json: Some("{\"os\":\"iOS 19\",\"platform\":\"ios\"}".to_owned()),
                updated_at: "2026-04-12T10:00:00Z".to_owned(),
            },
        ],
    )?;
    Ok((h, history.stops[0].peer_id.clone()))
}

#[test]
fn relayed_attribution_credits_verified_author_and_attaches_own_device_labels() -> TestRes<()> {
    let (mut h, peer_id) = setup_relayed_note_fixture()?;
    let alice_dev = format!(
        "device:11111111-1111-4111-8111-111111111111:{}",
        "a".repeat(64)
    );
    let alice_phone = format!(
        "device:22222222-2222-4222-8222-222222222222:{}",
        "b".repeat(64)
    );
    let bob_dev = format!(
        "device:33333333-3333-4333-8333-333333333333:{}",
        "c".repeat(64)
    );

    seed_relayed_span(
        &h,
        "u-relayed-1",
        &peer_id,
        "user-bob",
        &bob_dev,
        "fp-bob",
        &alice_dev,
    )?;
    let listed: ListDocumentAttributionResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/ListDocumentAttribution",
        &ListDocumentAttributionRequest {
            local_id: "relayed-note-1".to_owned(),
            app_kind: None,
        },
    )?;
    assert_eq!(listed.spans.len(), 1);
    let span = &listed.spans[0];
    assert_eq!(span.authority_kind, "relayed");
    assert_eq!(span.writer_user_id, "user-bob");
    assert_eq!(span.author_user_id.as_deref(), Some("user-alice"));
    assert_eq!(span.author_device_id.as_deref(), Some(alice_dev.as_str()));
    assert_eq!(span.author_key_fingerprint.as_deref(), Some("fp-alice"));
    assert_eq!(span.author_device_label.as_deref(), Some("MacBook Pro"));
    assert_eq!(span.writer_device_label, None);
    // Blame, contributors, and peer_writers continue crediting the verified
    // WriteHeader uploader (Bob), while the span surfaces the PeerClaim holder (Alice).
    assert_eq!(
        listed
            .peer_writers
            .get(&peer_id)
            .map(|w| w.writer_user_id.as_str()),
        Some("user-bob")
    );

    let blame: InspectDocumentBlameResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/InspectDocumentBlame",
        &InspectDocumentBlameRequest {
            local_id: "relayed-note-1".to_owned(),
            app_kind: None,
            max_characters: None,
            stop_index: None,
        },
    )?;
    let report = blame.blame.expect("blame report");
    assert_eq!(report.contributors.len(), 1);
    assert_eq!(report.contributors[0].writer_user_id, "user-bob");
    let text_blame = report.text_blame.expect("text blame");
    assert_eq!(text_blame.writers.len(), 1);
    assert_eq!(text_blame.writers[0].writer_user_id, "user-bob");

    // Sibling own-device relay populates BOTH authorDeviceLabel AND writerDeviceLabel!
    seed_relayed_span(
        &h,
        "u-relayed-self",
        &peer_id,
        "user-alice",
        &alice_phone,
        "fp-alice-phone",
        &alice_dev,
    )?;
    let self_relayed: ListDocumentAttributionResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/ListDocumentAttribution",
        &ListDocumentAttributionRequest {
            local_id: "relayed-note-1".to_owned(),
            app_kind: None,
        },
    )?;
    assert_eq!(
        self_relayed.spans[0].author_device_label.as_deref(),
        Some("MacBook Pro")
    );
    assert_eq!(
        self_relayed.spans[0].writer_device_label.as_deref(),
        Some("iOS (iOS 19)")
    );
    Ok(())
}
