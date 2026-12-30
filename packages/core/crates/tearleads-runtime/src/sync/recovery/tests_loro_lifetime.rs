//! Protobuf dispatch tests for host-supplied Loro crash-window policy,
//! stable lifetime IDs, positive visibility-marker reconciliation
//! (`confirmed_visible_lifetimes` / `retained_loro_visible_lifetimes`),
//! fail-closed `IsolateOnly` orphan claiming, and clean-close window cleanup.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeMap;

use tearleads_client::repos::document_runtime::{
    DocumentLoroWindow, LoroWindowKind, get_loro_isolation, list_foreign_loro_windows,
    write_loro_window,
};
use tearleads_client::repos::verdicts::list_recorded_import_voids;
use tearleads_engine::sync::document_loro_isolation::LoroWindowPolicy;
use tearleads_engine::sync::document_pull::DOCUMENT_VERDICT_JUDGE;
use tearleads_proto::engine::v1::{
    LoroWindowPolicy as ProtoLoroWindowPolicy, RemoteContainerMutationOperation,
    RemoteContainerMutationRequest, RemoteContainerMutationResponse, SyncInitRequest,
    SyncInitResponse, SyncLoroLifetimeConfig, SyncSetSessionRequest, SyncSetSessionResponse,
};
use tearleads_proto::v1::ErrorCode;

use crate::containers::tests_proto_containers::TestRes;
use crate::host_bridge::HostStoragePort;
use crate::sync::recovery::sync_loro_lifetime::clear_own_loro_windows_on_clean_close;
use crate::tests_proto_dispatch::ProtoHarness;

const APP: &str = "documents";
const DOC_ID: &str = "doc-loro-1";
const LOCAL_ID: &str = "loc-loro-1";
const NOW: &str = "2026-06-01T00:00:00.000Z";

fn seed_window(
    h: &ProtoHarness,
    local_id: &str,
    lifetime_id: &str,
    window_id: &str,
    counts: bool,
) -> TestRes<()> {
    let mut storage = HostStoragePort::new(&h.host);
    let _ = write_loro_window(
        &mut storage,
        &DocumentLoroWindow {
            app_kind: APP.to_owned(),
            local_id: local_id.to_owned(),
            lifetime_id: lifetime_id.to_owned(),
            window_id: window_id.to_owned(),
            document_id: DOC_ID.to_owned(),
            update_ids: r#"["u-killer"]"#.to_owned(),
            counts,
            judge: DOCUMENT_VERDICT_JUDGE.to_owned(),
            opened_at: NOW.to_owned(),
            kind: LoroWindowKind::Read,
        },
    )?;
    Ok(())
}

fn seed_doc_row(h: &mut ProtoHarness, local_id: &str) -> TestRes<()> {
    let _ = crate::test_host::upsert_and_save_note_proto(
        &h.host,
        &mut h.state,
        &crate::test_host::SeedFolderNote {
            container_id: "ctr-loro-1",
            display_name: "Loro Folder",
            local_id,
            document_id: DOC_ID,
            runtime_peer_seed: "seed-loro-note",
            text: "hello",
        },
        Vec::new(),
    )?;
    Ok(())
}

fn auth_and_install_creds(h: &mut ProtoHarness) -> TestRes<()> {
    let _: SyncSetSessionResponse = h.call(
        "tearleads.engine.v1.EngineSyncService/SyncSetSession",
        &SyncSetSessionRequest {
            user_id: "alice".to_owned(),
            token: "tok-loro".to_owned(),
            issued_at_ms: 1_775_044_800_000,
            login_ws_ticket: None,
        },
    )?;
    crate::sync::tests_proto_sync_remote::install_credentials(h)
}

fn verify_doc_history_proto(h: &mut ProtoHarness, local_id: &str) -> TestRes<()> {
    let mut req = RemoteContainerMutationRequest::default();
    req.operation = RemoteContainerMutationOperation::VerifyDocumentHistory.into();
    req.app_kind = Some(APP.to_owned());
    req.local_id = Some(local_id.to_owned());
    req.document_id = Some(DOC_ID.to_owned());
    let _: RemoteContainerMutationResponse = h.call(
        "tearleads.engine.v1.EngineRemoteWorkflowService/RemoteContainerMutation",
        &req,
    )?;
    Ok(())
}

fn sync_init_req(loro_lifetime: Option<SyncLoroLifetimeConfig>) -> SyncInitRequest {
    let mut req = crate::sync::tests_proto_sync_remote::sync_init_req("alice", "dev-a");
    req.loro_lifetime = loro_lifetime;
    req
}

fn sync_init_with_loro(
    h: &mut ProtoHarness,
    loro_lifetime: Option<SyncLoroLifetimeConfig>,
) -> TestRes<SyncInitResponse> {
    h.call(
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &sync_init_req(loro_lifetime),
    )
}

#[test]
fn isolate_only_and_omitted_loro_lifetime_never_charge_foreign_counting_windows() -> TestRes<()> {
    // 1. Omitted loro_lifetime (e.g. cold_start_pump or fallback IsolateOnly) claiming
    //    a prior counts=true row (e.g. HiddenKill from a CountVisibleDeaths session)
    //    MUST isolate without recording any loro_runtime attempt!
    let mut h_none = ProtoHarness::open_migrated()?;
    seed_doc_row(&mut h_none, "loc-none")?;
    seed_window(&h_none, "loc-none", "life-prior-hidden", "w-1", true)?;
    let res = sync_init_with_loro(&mut h_none, None)?;
    assert_eq!(res.retained_loro_visible_lifetimes, Vec::<String>::new());
    auth_and_install_creds(&mut h_none)?;
    verify_doc_history_proto(&mut h_none, "loc-none")?;
    {
        let mut storage = HostStoragePort::new(&h_none.host);
        assert_eq!(
            list_recorded_import_voids(&mut storage, APP, "loc-none", DOCUMENT_VERDICT_JUDGE)?,
            Vec::new()
        );
        assert!(get_loro_isolation(&mut storage, APP, "loc-none")?.is_some());
    }

    // 2. Explicit IsolateOnly claiming a prior counts=true row also records 0 attempts.
    let mut h_iso = ProtoHarness::open_migrated()?;
    seed_doc_row(&mut h_iso, "loc-iso")?;
    seed_window(&h_iso, "loc-iso", "life-prior-hidden", "w-1", true)?;
    let _ = sync_init_with_loro(
        &mut h_iso,
        Some(SyncLoroLifetimeConfig {
            policy: ProtoLoroWindowPolicy::IsolateOnly.into(),
            ..Default::default()
        }),
    )?;
    auth_and_install_creds(&mut h_iso)?;
    verify_doc_history_proto(&mut h_iso, "loc-iso")?;
    {
        let mut storage = HostStoragePort::new(&h_iso.host);
        assert_eq!(
            list_recorded_import_voids(&mut storage, APP, "loc-iso", DOCUMENT_VERDICT_JUDGE)?,
            Vec::new()
        );
        assert!(get_loro_isolation(&mut storage, APP, "loc-iso")?.is_some());
    }

    // 3. Rejects CountVisibleDeaths when lifetime_id is omitted.
    let msg = h_iso.expect_err_message(
        "tearleads.engine.v1.EngineSyncService/SyncInit",
        &sync_init_req(Some(SyncLoroLifetimeConfig {
            policy: ProtoLoroWindowPolicy::CountVisibleDeaths.into(),
            ..Default::default()
        })),
        ErrorCode::InvalidArgument,
    )?;
    assert!(
        msg.contains("lifetimeId"),
        "expected missing lifetimeId error, got {msg}"
    );
    Ok(())
}

#[test]
fn sync_init_reconciles_positive_visible_markers_counts_confirmed_and_cleans_close() -> TestRes<()>
{
    let mut h = ProtoHarness::open_migrated()?;
    seed_doc_row(&mut h, LOCAL_ID)?;
    seed_window(&h, LOCAL_ID, "life-hidden", "w-h", true)?;
    seed_window(&h, LOCAL_ID, "life-visible-crash", "w-v", true)?;
    seed_window(&h, LOCAL_ID, "life-current", "w-self", true)?;

    // Only `life-visible-crash` and `life-no-window` had visible markers in storage;
    // `life-hidden` lacked one (`HiddenKill` / clean exit / quota failure) and is deleted.
    let res = sync_init_with_loro(
        &mut h,
        Some(SyncLoroLifetimeConfig {
            policy: ProtoLoroWindowPolicy::CountVisibleDeaths.into(),
            lifetime_id: Some("life-current".to_owned()),
            confirmed_visible_lifetimes: vec![
                "life-visible-crash".to_owned(),
                "life-no-window".to_owned(),
                "life-current".to_owned(),
            ],
        }),
    )?;
    assert_eq!(
        res.retained_loro_visible_lifetimes,
        vec!["life-visible-crash".to_owned()]
    );
    auth_and_install_creds(&mut h)?;

    let exec = h
        .state
        .sync
        .as_ref()
        .and_then(|rt| rt.executor.as_ref())
        .expect("installed executor");
    assert_eq!(
        exec.loro_window_policy(),
        LoroWindowPolicy::CountVisibleDeaths
    );
    assert_eq!(exec.loro_lifetime_id(), Some("life-current"));

    let remaining = {
        let mut storage = HostStoragePort::new(&h.host);
        list_foreign_loro_windows(&mut storage, APP, LOCAL_ID, "nobody")?
    };
    let by_life: BTreeMap<&str, bool> = remaining
        .iter()
        .map(|w| (w.lifetime_id.as_str(), w.counts))
        .collect();
    assert!(!by_life.contains_key("life-hidden"));
    assert_eq!(by_life.get("life-visible-crash"), Some(&true));
    assert_eq!(by_life.get("life-current"), Some(&true));

    // Under CountVisibleDeaths, claiming the confirmed visible crash charges 1 attempt.
    verify_doc_history_proto(&mut h, LOCAL_ID)?;
    {
        let mut storage = HostStoragePort::new(&h.host);
        let voids =
            list_recorded_import_voids(&mut storage, APP, LOCAL_ID, DOCUMENT_VERDICT_JUDGE)?;
        assert_eq!(voids.len(), 1);
        assert_eq!(voids[0].update_id, "u-killer");
        assert_eq!(voids[0].attempts, Some(1));
    }

    // Re-SyncInit omitting loro_lifetime carries over the active policy and lifetime_id.
    let _ = sync_init_with_loro(&mut h, None)?;
    let rt = h.state.sync.as_ref().expect("sync runtime");
    assert_eq!(
        rt.loro_lifetime.policy,
        LoroWindowPolicy::CountVisibleDeaths
    );
    assert_eq!(
        rt.loro_lifetime.lifetime_id.as_deref(),
        Some("life-current")
    );

    // Explicit IsolateOnly overrides carried CountVisibleDeaths while keeping lifetime_id.
    let _ = sync_init_with_loro(
        &mut h,
        Some(SyncLoroLifetimeConfig {
            policy: ProtoLoroWindowPolicy::IsolateOnly.into(),
            ..Default::default()
        }),
    )?;
    let rt = h.state.sync.as_ref().expect("sync runtime");
    assert_eq!(rt.loro_lifetime.policy, LoroWindowPolicy::IsolateOnly);
    assert_eq!(
        rt.loro_lifetime.lifetime_id.as_deref(),
        Some("life-current")
    );

    // Clean close deletes only this lifetime's own open windows, leaving foreign crashes intact.
    seed_window(&h, LOCAL_ID, "life-other-crash", "w-o", true)?;
    clear_own_loro_windows_on_clean_close(&h.host, &h.state);
    let mut storage = HostStoragePort::new(&h.host);
    let after_close = list_foreign_loro_windows(&mut storage, APP, LOCAL_ID, "nobody")?;
    let after_ids: Vec<&str> = after_close.iter().map(|w| w.lifetime_id.as_str()).collect();
    assert_eq!(after_ids, vec!["life-other-crash"]);
    Ok(())
}
