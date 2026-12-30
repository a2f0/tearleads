#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::VecDeque;
use std::sync::Arc;

use serde_json::{Value, json};
use tearleads_client::ports::{
    ClockPort, HttpHeader, HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError, RngPort,
    SqlQuery, SqlValue, StoragePort,
};
use tearleads_client::repos::document_attribution::{
    AttributionAuthorityKind, list_document_verified_attribution,
};
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, append_history_updates,
};
use tearleads_client::repos::incidents::list_security_incidents;
use tearleads_client::repos::transparency_pins::get_transparency_log_pin;
use tearleads_core::encode_lower_hex;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::document::document_content_key_bundle_hash;
use tearleads_core::pqc::ml_dsa87_keygen;
use tearleads_core::transparency::{
    DocumentContentKeyBundleLeaf, RootIdentityPopLeaf, TransparencyLeaf, TransparencyProofEnvelope,
    UnsignedRootIdentityPop, parse_known_checkpoints_json, sign_root_identity_pop,
};
use tearleads_sqlite::NativeSqliteConnection;
use zeroize::Zeroizing;

use super::transparency_enforce_tests::{
    EngineLogFixture, GLOBAL_LOG, SHARD_LOG, envelope_to_json, make_manifest, open_db,
};
use crate::blobs::PureRustBulkCrypto;
use crate::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, get_import_blob_metadata,
};
use crate::sync::SyncError;
use crate::sync::document_push::{
    DocumentPushOutcome, DocumentPushRequest, push_queued_document_updates,
};
use crate::sync::document_sync_wire::DocumentPullFrontier;
use crate::sync::http::{SessionContext, SyncHttpClient};
use crate::transparency::{
    KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER, TransparencyRouteKind, classify_transparency_route,
};

pub(crate) const API_ORIGIN: &str = "https://api.tearleads.test";
pub(crate) const NOW_UNIX: u64 = 1_798_545_600;
pub(crate) const NOW_MS: u64 = NOW_UNIX * 1_000;
pub(crate) const NOW_ISO: &str = "2026-12-29T12:00:00.000Z";

pub(crate) struct FixedClock(pub(crate) u64);
impl ClockPort for FixedClock {
    fn now_ms(&self) -> u64 {
        self.0
    }
}

struct SeededRng(u8);
impl RngPort for SeededRng {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), PortError> {
        for b in dest {
            self.0 = self.0.wrapping_add(17);
            *b = self.0;
        }
        Ok(())
    }
}

pub(crate) struct ScriptedHttp {
    responses: VecDeque<HttpResponse>,
    pub(crate) recorded: Vec<HttpRequest>,
}

impl ScriptedHttp {
    pub(crate) fn new(responses: Vec<HttpResponse>) -> Self {
        Self {
            responses: VecDeque::from(responses),
            recorded: Vec::new(),
        }
    }
}

impl HttpPort for ScriptedHttp {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        self.recorded.push(request.clone());
        self.responses
            .pop_front()
            .ok_or_else(|| PortError::Network("unexpected extra HTTP request".to_owned()))
    }
}

pub(crate) fn json_resp(status: u16, body: &Value) -> HttpResponse {
    HttpResponse {
        status,
        headers: vec![HttpHeader {
            name: "content-type".to_owned(),
            value: "application/json".to_owned(),
        }],
        body: serde_json::to_vec(body).unwrap(),
    }
}

pub(crate) fn build_user_identity_payload(
    user_id: &str,
    key_seed: [u8; 32],
) -> (Value, TransparencyLeaf) {
    let (verify_key, sign_key) = ml_dsa87_keygen(&key_seed).unwrap();
    let sign_fp = encode_lower_hex(&sha256_bytes(&verify_key));
    let rec_fp = encode_lower_hex(&sha256_bytes(&[key_seed[0].wrapping_add(1)]));
    let bundle_fp = encode_lower_hex(&sha256_bytes(&[key_seed[0].wrapping_add(2)]));
    let unsigned = UnsignedRootIdentityPop {
        user_id: user_id.to_owned(),
        identity_trust_domain: API_ORIGIN.to_owned(),
        root_signing_key_fingerprint: sign_fp.clone(),
        root_recovery_key_fingerprint: rec_fp.clone(),
        identity_bundle_fingerprint: bundle_fp.clone(),
        signed_at: NOW_ISO.to_owned(),
    };
    let stmt_hash = encode_lower_hex(&unsigned.statement_hash().unwrap());
    let signed = sign_root_identity_pop(unsigned, &sign_key, &[], true).unwrap();
    let pop_val: Value = serde_json::from_str(&signed.to_canonical_json().unwrap()).unwrap();
    let leaf = TransparencyLeaf::RootIdentityPop(RootIdentityPopLeaf {
        user_id: user_id.to_owned(),
        root_signing_key_fingerprint: sign_fp,
        root_recovery_key_fingerprint: rec_fp,
        identity_bundle_fingerprint: bundle_fp,
        statement_hash: stmt_hash,
    });
    (
        json!({ "userId": user_id, "rootIdentityPop": pop_val }),
        leaf,
    )
}

fn build_dek_bundle(org_id: &str, doc_id: &str, epoch: u64) -> (Value, TransparencyLeaf) {
    let link_hash = encode_lower_hex(&sha256_bytes(format!("link:{doc_id}:{epoch}").as_bytes()));
    let commit = encode_lower_hex(&sha256_bytes(format!("commit:{doc_id}:{epoch}").as_bytes()));
    let auth_hash = encode_lower_hex(&sha256_bytes(b"auth-manifest"));
    let open_hash = encode_lower_hex(&sha256_bytes(b"open-manifest"));
    let signer_fp = encode_lower_hex(&sha256_bytes(b"signer"));
    let dev_hash = encode_lower_hex(&sha256_bytes(b"dev-chain"));
    let sb = json!({
        "version": 1,
        "documentId": doc_id,
        "organizationId": org_id,
        "contentKeyEpoch": epoch,
        "linkSetManifestHash": link_hash,
        "authorizingManifestHashes": [auth_hash],
        "openingContainerManifestHashes": [open_hash],
        "contentKeyCommitment": commit,
        "predecessorBridgeHash": Value::Null,
        "sealedKeyringHash": Value::Null,
        "signerUserId": "alice",
        "signerDeviceId": format!("device:d1:{dev_hash}"),
        "signerKeyFingerprint": signer_fp,
        "signedAt": NOW_ISO,
        "signature": "AA==",
    });
    let canon = crate::sync::artifact_from_json(&sb).unwrap();
    let digest = tearleads_core::keying::read_artifact(
        Some(&canon),
        "signedBundle",
        document_content_key_bundle_hash,
    )
    .unwrap()
    .unwrap();
    let bundle_hash = encode_lower_hex(&digest);
    let leaf = TransparencyLeaf::DocumentContentKeyBundle(DocumentContentKeyBundleLeaf {
        document_id: doc_id.to_owned(),
        organization_id: org_id.to_owned(),
        content_key_epoch: epoch,
        prev_hash: None,
        bundle_hash,
        link_set_manifest_hash: link_hash,
        content_key_commitment: commit,
    });
    (sb, leaf)
}

fn known_checkpoints_header(req: &HttpRequest) -> Vec<(String, u64, u64)> {
    let raw = req
        .headers
        .iter()
        .find(|h| {
            h.name
                .eq_ignore_ascii_case(KNOWN_TRANSPARENCY_CHECKPOINTS_HEADER)
        })
        .expect("missing X-Tearleads-Known-Checkpoints header");
    parse_known_checkpoints_json(&raw.value)
        .unwrap()
        .into_iter()
        .map(|k| (k.log_id, k.seen_tree_size, k.witnessed_tree_size))
        .collect()
}

pub(crate) fn make_authed_client<'a>(
    http: &'a mut ScriptedHttp,
    clock: &'a FixedClock,
    manifest: Arc<tearleads_core::transparency::TransparencyTrustManifest>,
) -> SyncHttpClient<'a, ScriptedHttp, FixedClock> {
    let mut client = SyncHttpClient::new(API_ORIGIN, http, clock).unwrap();
    client
        .set_session(SessionContext {
            user_id: "alice".to_owned(),
            token: "tok-1".to_owned(),
            issued_at_ms: NOW_MS,
            login_ws_ticket: None,
        })
        .unwrap();
    client.set_transparency_manifest_arc(Some(manifest));
    client
}

const ROUTE_CASES_A: [(HttpMethod, &str, TransparencyRouteKind); 16] = [
    (
        HttpMethod::Get,
        "/auth/device-state/keys",
        TransparencyRouteKind::AuthDeviceStateKeys,
    ),
    (
        HttpMethod::Put,
        "/auth/device-state",
        TransparencyRouteKind::AuthDeviceStateCommit,
    ),
    (
        HttpMethod::Get,
        "/auth/device-states/alice?afterVersion=0",
        TransparencyRouteKind::AuthDeviceStateChain,
    ),
    (
        HttpMethod::Post,
        "/auth/register",
        TransparencyRouteKind::AuthRegister,
    ),
    (
        HttpMethod::Get,
        "/auth/user-identity/alice",
        TransparencyRouteKind::AuthUserIdentity,
    ),
    (
        HttpMethod::Post,
        "/blobs/b1/attachment-bindings",
        TransparencyRouteKind::BlobAttachmentBind,
    ),
    (
        HttpMethod::Post,
        "/blobs/b1/attachment-bindings/bind1/detach",
        TransparencyRouteKind::BlobAttachmentDetach,
    ),
    (
        HttpMethod::Post,
        "/containers/with-metadata-document",
        TransparencyRouteKind::ContainerCreateWithMetadata,
    ),
    (
        HttpMethod::Post,
        "/containers/writer-projections/query",
        TransparencyRouteKind::ContainerWriterProjectionsQuery,
    ),
    (
        HttpMethod::Post,
        "/containers/c1/delete",
        TransparencyRouteKind::ContainerDelete,
    ),
    (
        HttpMethod::Get,
        "/containers/c1/kek-log",
        TransparencyRouteKind::ContainerKekLog,
    ),
    (
        HttpMethod::Post,
        "/containers/c1/move",
        TransparencyRouteKind::ContainerMutation,
    ),
    (
        HttpMethod::Post,
        "/containers/c1/recite",
        TransparencyRouteKind::ContainerMutation,
    ),
    (
        HttpMethod::Post,
        "/containers/c1/rekey",
        TransparencyRouteKind::ContainerMutation,
    ),
    (
        HttpMethod::Post,
        "/containers/c1/revoke",
        TransparencyRouteKind::ContainerMutation,
    ),
    (
        HttpMethod::Post,
        "/containers/c1/share",
        TransparencyRouteKind::ContainerMutation,
    ),
];

const ROUTE_CASES_B: [(HttpMethod, &str, TransparencyRouteKind); 19] = [
    (
        HttpMethod::Post,
        "/documents/pulls/query",
        TransparencyRouteKind::DocumentPullsQuery,
    ),
    (
        HttpMethod::Post,
        "/documents/writer-projections/query",
        TransparencyRouteKind::DocumentWriterProjectionsQuery,
    ),
    (
        HttpMethod::Get,
        "/documents/d1/attachments",
        TransparencyRouteKind::DocumentAttachmentsList,
    ),
    (
        HttpMethod::Get,
        "/documents/d1/attachments/recoverable",
        TransparencyRouteKind::DocumentAttachmentsList,
    ),
    (
        HttpMethod::Get,
        "/documents/d1/dek-log",
        TransparencyRouteKind::DocumentDekLog,
    ),
    (
        HttpMethod::Post,
        "/documents/d1/link",
        TransparencyRouteKind::DocumentLinkSetMutation,
    ),
    (
        HttpMethod::Post,
        "/documents/d1/unlink",
        TransparencyRouteKind::DocumentLinkSetMutation,
    ),
    (
        HttpMethod::Get,
        "/documents/d1/purge",
        TransparencyRouteKind::DocumentPurgeGet,
    ),
    (
        HttpMethod::Post,
        "/documents/d1/purge",
        TransparencyRouteKind::DocumentPurgePost,
    ),
    (
        HttpMethod::Post,
        "/documents/d1/sync",
        TransparencyRouteKind::DocumentSync,
    ),
    (
        HttpMethod::Post,
        "/documents",
        TransparencyRouteKind::DocumentCreate,
    ),
    (
        HttpMethod::Put,
        "/organizations/org-1/groups/grp-1/policy-commit",
        TransparencyRouteKind::OrgGroupPolicyCommit,
    ),
    (
        HttpMethod::Delete,
        "/organizations/org-1/groups/grp-1",
        TransparencyRouteKind::OrgGroupDelete,
    ),
    (
        HttpMethod::Post,
        "/organizations/org-1/groups",
        TransparencyRouteKind::OrgGroupCreate,
    ),
    (
        HttpMethod::Get,
        "/organizations/org-1/policy-history",
        TransparencyRouteKind::OrgPolicyHistory,
    ),
    (
        HttpMethod::Post,
        "/organizations",
        TransparencyRouteKind::OrgCreate,
    ),
    (
        HttpMethod::Get,
        "/principals/history?organizationId=org-1",
        TransparencyRouteKind::PrincipalHistory,
    ),
    (
        HttpMethod::Get,
        "/principals/group/grp-1/policy/member-envelopes",
        TransparencyRouteKind::PrincipalMemberEnvelopes,
    ),
    (
        HttpMethod::Get,
        "/principals/group/grp-1/policy",
        TransparencyRouteKind::PrincipalPolicy,
    ),
];

#[test]
fn route_classifier_covers_all_35_openapi_endpoints() {
    use HttpMethod::{Get, Post};
    for (method, path, expected) in ROUTE_CASES_A.into_iter().chain(ROUTE_CASES_B) {
        assert_eq!(classify_transparency_route(method, path), Some(expected));
    }
    for (method, path) in [
        (Post, "/auth/logout"),
        (Post, "/sync/ws-ticket"),
        (Post, "/containers/children"),
        (Get, "/organization-memberships"),
        (
            Get,
            "/transparency/logs/x/proofs/inclusion?treeSize=1&leafHash=aa",
        ),
        (
            Get,
            "/transparency/logs/x/proofs/consistency?first=1&second=2",
        ),
    ] {
        assert_eq!(classify_transparency_route(method, path), None);
    }
}

fn seed_queued_doc(db: &mut NativeSqliteConnection, update_uuid: &str) -> String {
    let _ = db
        .exec(&SqlQuery {
            sql: r#"INSERT INTO "documents" (app_kind, local_id, document_id, updated_at)
                    VALUES ('documents', 'loc-1', 'doc-1', ?1)"#
                .to_owned(),
            bindings: vec![SqlValue::Text(NOW_ISO.to_owned())],
        })
        .unwrap();
    let doc = create_document_with_peer_id(7).unwrap();
    doc.get_text("text").insert(0, "verified").unwrap();
    let update_bytes = doc.export(loro::ExportMode::all_updates()).unwrap();
    let meta = get_import_blob_metadata(&update_bytes).unwrap();
    let end_vv = encode_version_vector(&doc);
    append_history_updates(
        db,
        &[DocumentHistoryUpdate {
            id: format!("local:{update_uuid}"),
            app_kind: "documents".to_owned(),
            local_id: "loc-1".to_owned(),
            update_data: encode_base64(&update_bytes),
            created_at: NOW_ISO.to_owned(),
            state: HistoryUpdateState::QueuedLocal {
                update_id: update_uuid.to_owned(),
                rekey_count: 0,
                partial: Some(tearleads_client::repos::history::PartialVersionRange {
                    start_version_vector: meta.partial_start_version_vector,
                    end_version_vector: meta.partial_end_version_vector,
                }),
            },
        }],
    )
    .unwrap();
    end_vv
}

#[test]
fn honest_wire_flow_advances_pins_and_populates_attribution_coords() {
    let mut db = open_db();
    let mut fx = EngineLogFixture::new(GLOBAL_LOG, [0x11; 32], "wit-1", [0x22; 32]);
    let manifest = Arc::new(make_manifest(&fx, None));

    let (mut id_body, id_leaf) = build_user_identity_payload("alice", [0x31; 32]);
    let idx0 = fx.append(&id_leaf);
    id_body["transparencyProof"] = envelope_to_json(&TransparencyProofEnvelope {
        logs: vec![fx.bundle((1, 1), (0, 0), NOW_UNIX - 30, &[idx0], 1)],
    });

    let (sb, dek_leaf) = build_dek_bundle("org-1", "doc-1", 1);
    let idx1 = fx.append(&dek_leaf);
    let update_uuid = "11111111-1111-4111-8111-111111111111";
    let doc_sync_resp = json!({
        "documentId": "doc-1",
        "commitLsn": "0/2",
        "commitLsnMode": "tracked",
        "acceptedOutgoingUpdateIds": [update_uuid],
        "acceptedOutgoingUpdateCreatedAt": { update_uuid: NOW_ISO },
        "contentKeyBundles": [],
        "updates": [],
        "pullPage": {
            "hasMore": false, "nextCursor": null, "throughUpdateCount": 1, "throughUpdateId": update_uuid,
        },
        "transparencyProof": envelope_to_json(&TransparencyProofEnvelope {
            logs: vec![fx.bundle((2, 2), (1, 1), NOW_UNIX - 10, &[idx1], 2)],
        }),
    });

    let end_vv = seed_queued_doc(&mut db, update_uuid);
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &id_body),
        json_resp(200, &doc_sync_resp),
    ]);
    let clock = FixedClock(NOW_MS);
    let mut rng = SeededRng(3);
    let (writer_verify_key, writer_sign_key) = ml_dsa87_keygen(&[0x33; 32]).unwrap();
    let mut client = make_authed_client(&mut http, &clock, Arc::clone(&manifest));

    let _ = client
        .get_json_verified(&mut db, "/auth/user-identity/alice", true)
        .unwrap();
    let frontier = DocumentPullFrontier {
        document_id: "doc-1".to_owned(),
        content_key_epoch: 1,
        expected_link_set_manifest_hash: "a".repeat(64),
        expected_target_hash: "b".repeat(64),
        local_version_vector: Some(end_vv),
        max_page_updates: None,
        min_lsn: None,
        processed_through_update_id: None,
        pull_cursor: None,
    };
    let writer_device_id = format!("device:d1:{}", "c".repeat(64));
    let req_bundle = json!({ "signedBundle": sb });
    let push_req = DocumentPushRequest {
        app_kind: "documents",
        local_id: "loc-1",
        organization_id: "org-1",
        frontier: &frontier,
        current_dek: Zeroizing::new([0x55; 32]),
        authorizing_container_path_refs: &json!([]),
        dependency_manifest_hashes: &[],
        content_key_bundle: Some(&req_bundle),
        peer_signer_keys: None,
        writer_user_id: "alice",
        writer_device_id: &writer_device_id,
        writer_public_key: &writer_verify_key,
        writer_secret_key: Zeroizing::new(writer_sign_key),
        rekey_only_pass_count: 0,
        now_iso: NOW_ISO,
    };
    let outcome = push_queued_document_updates(
        &mut db,
        &mut client,
        &PureRustBulkCrypto,
        &mut rng,
        &push_req,
    )
    .unwrap();
    assert!(matches!(
        outcome,
        DocumentPushOutcome::Synced {
            settled_count: 1,
            ..
        }
    ));
    assert_eq!(
        known_checkpoints_header(&http.recorded[0]),
        vec![(GLOBAL_LOG.to_owned(), 0, 0)]
    );
    assert_eq!(
        known_checkpoints_header(&http.recorded[1]),
        vec![(GLOBAL_LOG.to_owned(), 1, 1)]
    );

    let rows = list_document_verified_attribution(&mut db, "documents", "loc-1").unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].authority_kind, AttributionAuthorityKind::Direct);
    assert_eq!(rows[0].transparency.log_id.as_deref(), Some(GLOBAL_LOG));
    assert_eq!(rows[0].transparency.tree_size, Some(2));
    assert_eq!(rows[0].transparency.leaf_index, Some(1));
}

#[test]
fn threat_matrix_omitted_unknown_and_tampered_inclusion_refuse() {
    let mut db = open_db();
    let mut fx = EngineLogFixture::new(GLOBAL_LOG, [0x41; 32], "wit-1", [0x42; 32]);
    let mut rogue_fx = EngineLogFixture::new(SHARD_LOG, [0x43; 32], "wit-2", [0x44; 32]);
    let manifest = Arc::new(make_manifest(&fx, None));
    let clock = FixedClock(NOW_MS);

    let (id1_raw, leaf1) = build_user_identity_payload("alice", [0x51; 32]);
    let _ = fx.append(&leaf1);
    let _ = rogue_fx.append(&leaf1);

    let mut http = ScriptedHttp::new(vec![json_resp(200, &id1_raw)]);
    let mut client = make_authed_client(&mut http, &clock, Arc::clone(&manifest));
    let err = client
        .get_json_verified(&mut db, "/auth/user-identity/alice", true)
        .unwrap_err();
    assert!(matches!(err, SyncError::TransparencyProofRefused(_)));
    assert!(
        get_transparency_log_pin(&mut db, GLOBAL_LOG)
            .unwrap()
            .is_none()
    );

    let mut bad = id1_raw;
    bad["transparencyProof"] = envelope_to_json(&TransparencyProofEnvelope {
        logs: vec![rogue_fx.bundle((1, 1), (0, 0), NOW_UNIX - 10, &[0], 1)],
    });
    let mut http = ScriptedHttp::new(vec![json_resp(200, &bad)]);
    let mut client = make_authed_client(&mut http, &clock, Arc::clone(&manifest));
    let err = client
        .get_json_verified(&mut db, "/auth/user-identity/alice", true)
        .unwrap_err();
    assert!(matches!(err, SyncError::TransparencyProofRefused(_)));

    let (mut id2_ok, leaf2) = build_user_identity_payload("bob", [0x52; 32]);
    let idx1 = fx.append(&leaf2);
    id2_ok["transparencyProof"] = envelope_to_json(&TransparencyProofEnvelope {
        logs: vec![fx.bundle((2, 2), (0, 0), NOW_UNIX - 10, &[idx1], 2)],
    });
    let mut http = ScriptedHttp::new(vec![json_resp(200, &id2_ok)]);
    let mut client = make_authed_client(&mut http, &clock, Arc::clone(&manifest));
    let _ = client
        .get_json_verified(&mut db, "/auth/user-identity/bob", true)
        .unwrap();

    let (mut id3, leaf3) = build_user_identity_payload("carol", [0x53; 32]);
    let idx2 = fx.append(&leaf3);
    let mut bundle = fx.bundle((3, 3), (2, 2), NOW_UNIX - 10, &[idx2], 3);
    bundle.inclusions[0].audit_path[0] = "f".repeat(64);
    id3["transparencyProof"] = envelope_to_json(&TransparencyProofEnvelope { logs: vec![bundle] });
    let mut http = ScriptedHttp::new(vec![json_resp(200, &id3)]);
    let mut client = make_authed_client(&mut http, &clock, manifest);
    let err = client
        .get_json_verified(&mut db, "/auth/user-identity/carol", true)
        .unwrap_err();
    assert!(matches!(err, SyncError::TransparencyProofRefused(_)));
    assert_eq!(
        get_transparency_log_pin(&mut db, GLOBAL_LOG)
            .unwrap()
            .unwrap()
            .latest_seen_checkpoint
            .unsigned
            .tree_size,
        2
    );
}

fn assert_compact_rollback_incident(
    db: &mut NativeSqliteConnection,
    fx: &EngineLogFixture,
    manifest: Arc<tearleads_core::transparency::TransparencyTrustManifest>,
    clock: &FixedClock,
) {
    let rb = json!({
        "id": "doc-rb", "manifestHash": "a".repeat(64),
        "transparencyProof": envelope_to_json(&TransparencyProofEnvelope {
            logs: vec![fx.bundle((1, 1), (0, 0), NOW_UNIX - 10, &[], 1)],
        }),
    });
    let mut http = ScriptedHttp::new(vec![json_resp(200, &rb)]);
    let err = make_authed_client(&mut http, clock, manifest)
        .post_json_verified(db, "/documents", Some(&json!({})), true)
        .unwrap_err();
    assert!(matches!(
        err,
        SyncError::TransparencySecurityViolation { .. }
    ));
    assert!(
        list_security_incidents(db, 50)
            .unwrap()
            .iter()
            .any(|i| i.code == "rollback")
    );
}

#[test]
fn threat_matrix_rollback_equivocation_and_stale_witness() {
    let mut db = open_db();
    let mut fx = EngineLogFixture::new(GLOBAL_LOG, [0x41; 32], "wit-1", [0x42; 32]);
    let manifest = Arc::new(make_manifest(&fx, None));
    let clock = FixedClock(NOW_MS);

    let (id1_raw, leaf1) = build_user_identity_payload("alice", [0x51; 32]);
    let idx0 = fx.append(&leaf1);
    let (mut id2_ok, leaf2) = build_user_identity_payload("bob", [0x52; 32]);
    let idx1 = fx.append(&leaf2);
    id2_ok["transparencyProof"] = envelope_to_json(&TransparencyProofEnvelope {
        logs: vec![fx.bundle((2, 2), (0, 0), NOW_UNIX - 10, &[idx1], 2)],
    });
    let mut http = ScriptedHttp::new(vec![json_resp(200, &id2_ok)]);
    let _ = make_authed_client(&mut http, &clock, Arc::clone(&manifest))
        .get_json_verified(&mut db, "/auth/user-identity/bob", true)
        .unwrap();
    assert_compact_rollback_incident(&mut db, &fx, Arc::clone(&manifest), &clock);

    // Rollback (treeSize 1 < pinned 2) -> TransparencySecurityViolation + security_incidents.
    let mut rollback = id1_raw;
    rollback["transparencyProof"] = envelope_to_json(&TransparencyProofEnvelope {
        logs: vec![fx.bundle((1, 1), (0, 0), NOW_UNIX - 10, &[idx0], 1)],
    });
    let mut http = ScriptedHttp::new(vec![json_resp(200, &rollback)]);
    let mut client = make_authed_client(&mut http, &clock, Arc::clone(&manifest));
    let err = client
        .get_json_verified(&mut db, "/auth/user-identity/alice", true)
        .unwrap_err();
    assert!(matches!(
        err,
        SyncError::TransparencySecurityViolation { .. }
    ));
    assert!(
        list_security_incidents(&mut db, 50)
            .unwrap()
            .iter()
            .any(|i| i.code == "rollback")
    );

    // Split-view / equivocation (forked root at treeSize 2).
    let mut fork_fx = EngineLogFixture::new(GLOBAL_LOG, [0x41; 32], "wit-1", [0x42; 32]);
    let (_, alt1) = build_user_identity_payload("eve1", [0x61; 32]);
    let (mut alt2_body, alt2) = build_user_identity_payload("eve2", [0x62; 32]);
    let _ = fork_fx.append(&alt1);
    let alt_idx1 = fork_fx.append(&alt2);
    alt2_body["transparencyProof"] = envelope_to_json(&TransparencyProofEnvelope {
        logs: vec![fork_fx.bundle((2, 2), (2, 2), NOW_UNIX - 5, &[alt_idx1], 2)],
    });
    let mut http = ScriptedHttp::new(vec![json_resp(200, &alt2_body)]);
    let mut client = make_authed_client(&mut http, &clock, Arc::clone(&manifest));
    let err = client
        .get_json_verified(&mut db, "/auth/user-identity/eve2", true)
        .unwrap_err();
    assert!(matches!(
        err,
        SyncError::TransparencySecurityViolation { .. }
    ));
    assert!(
        list_security_incidents(&mut db, 50)
            .unwrap()
            .iter()
            .any(|i| i.code == "equivocation")
    );

    // Stale witness >24h -> TransparencyWitnessFreshnessExpired, commits monotonic pin, zero false incidents.
    let before = list_security_incidents(&mut db, 50).unwrap().len();
    let (mut stale_body, leaf3) = build_user_identity_payload("dave", [0x54; 32]);
    let idx2 = fx.append(&leaf3);
    stale_body["transparencyProof"] = envelope_to_json(&TransparencyProofEnvelope {
        logs: vec![fx.bundle((3, 3), (2, 2), NOW_UNIX - 90_000, &[idx2], 3)],
    });
    let mut http = ScriptedHttp::new(vec![json_resp(200, &stale_body)]);
    let mut client = make_authed_client(&mut http, &clock, manifest);
    let err = client
        .get_json_verified(&mut db, "/auth/user-identity/dave", true)
        .unwrap_err();
    assert!(matches!(
        err,
        SyncError::TransparencyWitnessFreshnessExpired { .. }
    ));
    assert_eq!(
        get_transparency_log_pin(&mut db, GLOBAL_LOG)
            .unwrap()
            .unwrap()
            .latest_seen_checkpoint
            .unsigned
            .tree_size,
        3
    );
    assert_eq!(list_security_incidents(&mut db, 50).unwrap().len(), before);
}

#[test]
fn kek_log_dek_log_and_dek_bundles_fail_closed_on_missing_required_fields() {
    let fx = EngineLogFixture::new(GLOBAL_LOG, [0x58; 32], "wit-1", [0x59; 32]);
    let manifest = Arc::new(make_manifest(&fx, None));
    let clock = FixedClock(NOW_MS);
    let mut db = open_db();

    let cases = [
        (
            "kek-log epoch stripped accessManifestHash",
            HttpMethod::Get,
            "/containers/ctr-1/kek-log",
            json!({ "epochs": [{ "epoch": 1 }] }),
        ),
        (
            "kek-log missing epochs array",
            HttpMethod::Get,
            "/containers/ctr-1/kek-log",
            json!({}),
        ),
        (
            "dek-log missing epochs array",
            HttpMethod::Get,
            "/documents/doc-1/dek-log",
            json!({}),
        ),
        (
            "document sync contentKeyBundles entry missing signedBundle",
            HttpMethod::Post,
            "/documents/doc-1/sync",
            json!({ "contentKeyBundles": [{ "contentKeyEpoch": 1 }] }),
        ),
    ];
    for (label, method, path, body) in cases {
        let mut http = ScriptedHttp::new(vec![json_resp(200, &body)]);
        let mut client = make_authed_client(&mut http, &clock, Arc::clone(&manifest));
        let err = match method {
            HttpMethod::Get => client.get_json_verified(&mut db, path, true).unwrap_err(),
            HttpMethod::Post => client
                .post_json_verified(&mut db, path, Some(&json!({})), true)
                .unwrap_err(),
            _ => unreachable!(),
        };
        assert!(
            matches!(err, SyncError::TransparencyProofRefused(_)),
            "{label} must fail closed with TransparencyProofRefused, got {err:?}"
        );
    }
}
