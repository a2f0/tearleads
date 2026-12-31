#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{PortError, SqlQuery, SqlQueryResult, SqlValue, StoragePort};

use super::admin_org_read_model_tests::{
    GROUP_ADMINS, NOW_ISO, ORG_ID, USER_ID, admin_client, read_model_snapshot_page,
};
use crate::admin::org_read_model::{
    OrgReadModelPageWire, OrgReadModelReconcileOutcome, apply_committed_read_model_delta,
    reconcile_organization_read_model,
};
use crate::sync::SyncError;
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db};

struct InjectOnceStaleStorage<'a, S: StoragePort + ?Sized> {
    inner: &'a mut S,
    armed: bool,
}

impl<S: StoragePort + ?Sized> StoragePort for InjectOnceStaleStorage<'_, S> {
    fn exec(&mut self, query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        if self.armed && query.sql.contains("SAVEPOINT apply_org_read_model") {
            self.armed = false;
            self.inner.exec(&SqlQuery {
                sql: "UPDATE organization_read_model_state SET cursor = 'cur-concurrent' WHERE organization_id = ?1".to_owned(),
                bindings: vec![SqlValue::Text(ORG_ID.to_owned())],
            })?;
        }
        self.inner.exec(query)
    }
}

#[test]
fn read_model_refuses_non_advancing_has_more_cursor() {
    let dir = TempTestDir::new("admin-rm-loop");
    let mut db = open_chacha_db(&dir, "rm-loop.db", 15);
    let clock = FixedClock(1_765_000_000_000);
    let snap = read_model_snapshot_page("cur-1", None);
    let stalled_delta = json!({
        "version": 6,
        "organizationId": ORG_ID,
        "mode": "delta",
        "hasMore": true,
        "nextCursor": "cur-1",
        "currentUser": { "isOrgAdmin": true },
        "lanes": { "grants": snap["lanes"]["grants"] },
    });
    let mut http = ScriptedHttp::new(vec![json_resp(200, &snap), json_resp(200, &stalled_delta)]);
    let mut client = admin_client(&mut http, &clock);

    assert!(matches!(
        reconcile_organization_read_model(&mut db, &mut client, ORG_ID, USER_ID, NOW_ISO).unwrap(),
        OrgReadModelReconcileOutcome::Reconciled { .. }
    ));
    let err = reconcile_organization_read_model(&mut db, &mut client, ORG_ID, USER_ID, NOW_ISO)
        .unwrap_err();
    assert!(matches!(err, SyncError::Protocol(_)));
}

#[test]
fn read_model_recovers_from_binding_corruption_and_concurrent_stale_cursor() {
    let dir = TempTestDir::new("admin-rm-rec");
    let mut db = open_chacha_db(&dir, "rm-rec.db", 16);
    let clock = FixedClock(1_765_000_000_000);
    let snap1 = read_model_snapshot_page("cur-1", None);
    let delta_cur2 = json!({
        "version": 6,
        "organizationId": ORG_ID,
        "mode": "delta",
        "hasMore": false,
        "nextCursor": "cur-2",
        "currentUser": { "isOrgAdmin": true },
        "lanes": { "grants": snap1["lanes"]["grants"] },
    });
    let snap_rebuilt = read_model_snapshot_page("cur-rebuilt", None);

    // 1. Seed initial snapshot, then corrupt membership state_hash to trigger CorruptRow on delta.
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &snap1),
        json_resp(200, &delta_cur2),
        json_resp(200, &snap_rebuilt),
    ]);
    let mut client = admin_client(&mut http, &clock);
    assert!(matches!(
        reconcile_organization_read_model(&mut db, &mut client, ORG_ID, USER_ID, NOW_ISO).unwrap(),
        OrgReadModelReconcileOutcome::Reconciled { .. }
    ));
    db.exec(&SqlQuery {
        sql: "UPDATE organization_read_model_group_members SET state_hash = '0000000000000000000000000000000000000000000000000000000000000000' WHERE organization_id = ?1 AND group_id = ?2".to_owned(),
        bindings: vec![
            SqlValue::Text(ORG_ID.to_owned()),
            SqlValue::Text(GROUP_ADMINS.to_owned()),
        ],
    })
    .unwrap();

    // Delta apply fails with CorruptRow -> reconciler purges once and retries with unconditional snapshot.
    let rebuilt =
        reconcile_organization_read_model(&mut db, &mut client, ORG_ID, USER_ID, NOW_ISO).unwrap();
    let OrgReadModelReconcileOutcome::Reconciled { snapshot, .. } = rebuilt else {
        panic!("expected Reconciled after binding corruption recovery");
    };
    assert_eq!(snapshot.state.cursor, "cur-rebuilt");
    drop(client);
    assert!(http.seen[1].url.contains("cursor=cur-1"));
    assert!(!http.seen[2].url.contains("cursor="));

    // 2. Concurrent cursor movement triggers ApplyOrgReadModelOutcome::Stale -> retries with refreshed cursor.
    let delta_after_stale = json!({
        "version": 6,
        "organizationId": ORG_ID,
        "mode": "delta",
        "hasMore": false,
        "nextCursor": "cur-final",
        "currentUser": { "isOrgAdmin": true },
        "lanes": { "grants": snap1["lanes"]["grants"] },
    });
    let mut http2 = ScriptedHttp::new(vec![
        json_resp(200, &delta_cur2),
        json_resp(200, &delta_after_stale),
    ]);
    let mut client2 = admin_client(&mut http2, &clock);
    let mut stale_db = InjectOnceStaleStorage {
        inner: &mut db,
        armed: true,
    };
    let final_res =
        reconcile_organization_read_model(&mut stale_db, &mut client2, ORG_ID, USER_ID, NOW_ISO)
            .unwrap();
    let OrgReadModelReconcileOutcome::Reconciled {
        snapshot: final_snap,
        ..
    } = final_res
    else {
        panic!("expected Reconciled after stale cursor retry");
    };
    assert_eq!(final_snap.state.cursor, "cur-final");
    drop(client2);
    assert!(http2.seen[0].url.contains("cursor=cur-rebuilt"));
    assert!(http2.seen[1].url.contains("cursor=cur-concurrent"));
}

struct AlwaysFailStorage;

impl StoragePort for AlwaysFailStorage {
    fn exec(&mut self, _query: &SqlQuery) -> Result<SqlQueryResult, PortError> {
        Err(PortError::Io("injected read error".to_owned()))
    }
}

#[test]
fn committed_read_model_delta_propagates_storage_errors() {
    let snap = read_model_snapshot_page("cur-1", None);
    let delta = json!({
        "version": 6,
        "organizationId": ORG_ID,
        "mode": "delta",
        "hasMore": false,
        "nextCursor": "cur-2",
        "currentUser": { "isOrgAdmin": true },
        "lanes": { "grants": snap["lanes"]["grants"] },
    });
    let mut failing = AlwaysFailStorage;
    let err = apply_committed_read_model_delta(
        &mut failing,
        ORG_ID,
        USER_ID,
        "cur-1",
        OrgReadModelPageWire::from_wire(&delta),
        NOW_ISO,
    )
    .unwrap_err();
    assert!(matches!(err, SyncError::Repo(_)));
}
