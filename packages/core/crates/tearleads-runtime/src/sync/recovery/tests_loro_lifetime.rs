//! Protobuf dispatch tests for host-supplied Loro crash-window policy,
//! stable lifetime IDs, positive visibility-marker reconciliation
//! (`confirmed_visible_lifetimes` / `retained_loro_visible_lifetimes`), and
//! clean-close window cleanup.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::BTreeMap;

use tearleads_client::repos::document_runtime::{
    DocumentLoroWindow, LoroWindowKind, list_foreign_loro_windows, write_loro_window,
};
use tearleads_engine::sync::document_loro_isolation::LoroWindowPolicy;
use tearleads_proto::engine::v1::{
    LoroWindowPolicy as ProtoLoroWindowPolicy, SyncInitRequest, SyncInitResponse,
    SyncLoroLifetimeConfig,
};
use tearleads_proto::v1::ErrorCode;

use crate::containers::tests_proto_containers::TestRes;
use crate::host_bridge::HostStoragePort;
use crate::sync::recovery::sync_loro_lifetime::clear_own_loro_windows_on_clean_close;
use crate::tests_proto_dispatch::ProtoHarness;

const APP: &str = "documents";
const DOC_ID: &str = "doc-loro-1";
const LOCAL_ID: &str = "loc-loro-1";
const JUDGE: &str = "void-rules-1:test";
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
            judge: JUDGE.to_owned(),
            opened_at: NOW.to_owned(),
            kind: LoroWindowKind::Read,
        },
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
fn sync_init_defaults_to_isolate_only_and_rejects_count_visible_deaths_without_lifetime_id()
-> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
    seed_window(&h, LOCAL_ID, "life-prior", "w-1", false)?;

    let res = sync_init_with_loro(&mut h, None)?;
    assert_eq!(res.retained_loro_visible_lifetimes, Vec::<String>::new());
    crate::sync::tests_proto_sync_remote::install_credentials(&mut h)?;
    let exec = h
        .state
        .sync
        .as_ref()
        .and_then(|rt| rt.executor.as_ref())
        .expect("installed executor");
    assert_eq!(exec.loro_window_policy(), LoroWindowPolicy::IsolateOnly);
    assert!(exec.loro_lifetime_id().is_some());

    // IsolateOnly default never discards existing foreign isolation rows.
    let remaining = {
        let mut storage = HostStoragePort::new(&h.host);
        list_foreign_loro_windows(&mut storage, APP, LOCAL_ID, "nobody")?
    };
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].lifetime_id, "life-prior");

    let msg = h.expect_err_message(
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
fn sync_init_reconciles_positive_visible_markers_and_returns_retained_lifetimes() -> TestRes<()> {
    let mut h = ProtoHarness::open_migrated()?;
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
    // Only confirmed lifetimes that still have unclaimed rows are retained.
    assert_eq!(
        res.retained_loro_visible_lifetimes,
        vec!["life-visible-crash".to_owned()]
    );
    crate::sync::tests_proto_sync_remote::install_credentials(&mut h)?;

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
    clear_own_loro_windows_on_clean_close(&h.host, &h.state);
    let mut storage = HostStoragePort::new(&h.host);
    let after_close = list_foreign_loro_windows(&mut storage, APP, LOCAL_ID, "nobody")?;
    let after_ids: Vec<&str> = after_close.iter().map(|w| w.lifetime_id.as_str()).collect();
    assert_eq!(after_ids, vec!["life-visible-crash"]);
    Ok(())
}
