use std::collections::HashMap;

use tearleads_proto::engine::v1::{
    DocumentRowInput, NullableStringValue, SaveDocumentRequest, SaveDocumentResponse,
    SyncAuthorCredentials, SyncInitRequest, SyncInitResponse, SyncInstallCredentialsRequest,
    SyncInstallCredentialsResponse, SyncLogoutRequest, SyncLogoutResponse, SyncSetSessionRequest,
    SyncSetSessionResponse,
};

use crate::containers::tests_proto_containers::TestRes;
use crate::tests_proto_dispatch::ProtoHarness;
use crate::tests_proto_slices::{
    assert_bumped_only, fetch_document_session_slice, slice_rev_map, upsert_slice_folder,
};

fn save_mixed_contact_doc(
    h: &mut ProtoHarness,
    local_id: &str,
    text: &str,
    include_row: bool,
) -> TestRes<()> {
    let mut fields = HashMap::new();
    let _ = fields.insert(
        "firstName".to_owned(),
        NullableStringValue {
            value: Some("Ada".to_owned()),
        },
    );
    let rows = if include_row {
        let mut row_fields = HashMap::new();
        let _ = row_fields.insert("street".to_owned(), "1 Main".to_owned());
        vec![DocumentRowInput {
            id: "row-1".to_owned(),
            fields: row_fields,
        }]
    } else {
        Vec::new()
    };
    let mut req = SaveDocumentRequest::default();
    req.local_id = local_id.to_owned();
    req.container_id = Some("ctr-slice-1".to_owned());
    req.document_kind = Some("contact".to_owned());
    req.runtime_peer_seed = "mixed-seed-1".to_owned();
    req.text = Some(text.to_owned());
    req.fields = fields;
    req.rows = rows;
    let _: SaveDocumentResponse = h.call(
        "tearleads.engine.v1.EngineDocumentService/SaveDocument",
        &req,
    )?;
    Ok(())
}

const SYNC_CRED_SLICE_NAMES: &[&str] = &[
    "runtime",
    "sync-queues",
    "system-monitor",
    "document-session",
    "document-history",
];

fn call_sync_init(h: &mut ProtoHarness, user_id: &str, device_id: &str) -> TestRes<()> {
    let _: SyncInitResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &SyncInitRequest {
            api_origin: "https://api.example".to_owned(),
            app_kind: Some("documents".to_owned()),
            user_id: user_id.to_owned(),
            device_id: device_id.to_owned(),
            transparency_trust_manifest_json: None,
            loro_lifetime: None,
        },
    )?;
    Ok(())
}

fn call_sync_session(
    h: &mut ProtoHarness,
    user_id: &str,
    token: &str,
    issued_at_ms: u64,
) -> TestRes<()> {
    let _: SyncSetSessionResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncSetSession",
        &SyncSetSessionRequest {
            user_id: user_id.to_owned(),
            token: token.to_owned(),
            issued_at_ms,
            login_ws_ticket: None,
        },
    )?;
    Ok(())
}

fn call_install_user1(h: &mut ProtoHarness, peer_seed: &str) -> TestRes<()> {
    let mut install_req = SyncInstallCredentialsRequest::default();
    install_req.author = Some(SyncAuthorCredentials {
        organization_id: "org-1".to_owned(),
        signer_user_id: "user-1".to_owned(),
        signer_device_id: Some("dev-1".to_owned()),
        signer_public_key: Some(vec![1u8; 2592]),
        signer_secret_key: Some(vec![2u8; 4896]),
        use_enrolled_device_signer: false,
        use_open_root_identity: false,
        root_signing_key_fingerprint: None,
    });
    install_req.runtime_peer_seed = peer_seed.to_owned();
    let _: SyncInstallCredentialsResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncInstallCredentials",
        &install_req,
    )?;
    Ok(())
}

#[test]
fn proto_sync_install_credentials_and_logout_bump_document_slices() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    call_sync_init(&mut h, "user-1", "dev-1")?;
    call_sync_session(&mut h, "user-1", "tok-1", 1_775_044_800_000)?;

    let before_install = slice_rev_map(&mut h)?;
    call_install_user1(&mut h, "seed-1")?;
    let after_install = slice_rev_map(&mut h)?;
    assert_bumped_only(&before_install, &after_install, SYNC_CRED_SLICE_NAMES);

    let _: SyncLogoutResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncLogout",
        &SyncLogoutRequest {
            revoke_session: Some(false),
        },
    )?;
    let after_logout = slice_rev_map(&mut h)?;
    assert_bumped_only(&after_install, &after_logout, SYNC_CRED_SLICE_NAMES);
    Ok(())
}

#[test]
fn proto_sync_init_and_user_switch_bump_document_slices_and_clear_local_author() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    upsert_slice_folder(&mut h)?;
    save_mixed_contact_doc(&mut h, "unsynced-switch-1", "Draft", false)?;
    call_sync_init(&mut h, "user-1", "dev-1")?;
    call_sync_session(&mut h, "user-1", "tok-1", 1_775_044_800_000)?;
    call_install_user1(&mut h, "mixed-seed-1")?;

    let with_user1 = fetch_document_session_slice(&mut h, "unsynced-switch-1")?;
    assert_eq!(with_user1.attribution_spans.len(), 1);
    assert_eq!(with_user1.attribution_spans[0].writer_user_id, "user-1");

    // Re-initializing sync for another user drops the installed executor; both
    // document slices bump and stop attributing uncommitted edits to user-1.
    let before_reinit = slice_rev_map(&mut h)?;
    call_sync_init(&mut h, "user-2", "dev-2")?;
    let after_reinit = slice_rev_map(&mut h)?;
    assert_bumped_only(&before_reinit, &after_reinit, SYNC_CRED_SLICE_NAMES);
    let after_reinit_slice = fetch_document_session_slice(&mut h, "unsynced-switch-1")?;
    assert_eq!(after_reinit_slice.attribution_spans.len(), 0);

    // Updating the session for user-2 also bumps both document slices.
    call_sync_session(&mut h, "user-2", "tok-2", 1_775_044_801_000)?;
    let after_session = slice_rev_map(&mut h)?;
    assert_bumped_only(&after_reinit, &after_session, SYNC_CRED_SLICE_NAMES);
    Ok(())
}
