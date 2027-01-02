#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::org_read_model::{
    OrgPresentationProjection, has_org_presentation_denial,
};

use super::{TEST_API_ORIGIN, test_admin_client};
use crate::admin::org_read_model::{
    OrgReadModelPageWire, OrgReadModelReconcileOutcome, apply_committed_read_model_delta,
    load_org_read_model_snapshot, reconcile_organization_read_model,
};
use crate::admin::org_usage::{
    OrgDataUsageSyncOutcome, OrganizationDocumentUsageCategory, PendingBlobDeletionStatus,
    PendingBlobDeletionsQuery, list_organization_pending_blob_deletions,
    load_local_organization_data_usage, measure_organization_device_data_usage,
    parse_organization_data_usage, sync_organization_data_usage,
};
use crate::sync::SyncError;
use crate::sync::http::SyncHttpClient;
use crate::sync::tests::sync_transport_tests::{ScriptedHttp, json_resp};
use crate::test_support::{
    FixedClock, TempTestDir, open_chacha_db, seed_container, seed_document_stub,
};

pub(crate) const ORG_ID: &str = "11111111-1111-4111-8111-111111111111";
pub(crate) const USER_ID: &str = "22222222-2222-4222-8222-222222222222";
pub(crate) const GROUP_ADMINS: &str = "33333333-3333-4333-8333-333333333333";
const GROUP_MEMBERS: &str = "44444444-4444-4444-8444-444444444444";
pub(crate) const NOW_ISO: &str = "2026-04-01T12:00:00.000Z";

pub(crate) fn admin_client<'a>(
    http: &'a mut ScriptedHttp,
    clock: &'a FixedClock,
) -> SyncHttpClient<'a, ScriptedHttp, FixedClock> {
    test_admin_client(http, clock, USER_ID, "tok-admin")
}

fn sample_hash(ch: char) -> String {
    std::iter::repeat_n(ch, 64).collect()
}

fn snapshot_groups_lane() -> Value {
    json!({
        "organizationId": ORG_ID,
        "memberGroupId": GROUP_MEMBERS,
        "groups": [
            {
                "groupId": GROUP_ADMINS,
                "organizationId": ORG_ID,
                "isBuiltin": true,
                "createdAt": NOW_ISO,
                "currentState": {
                    "version": 1,
                    "keyEpoch": 1,
                    "keyFingerprint": sample_hash('c'),
                    "stateHash": sample_hash('d'),
                    "memberCount": 1,
                },
            },
            {
                "groupId": GROUP_MEMBERS,
                "organizationId": ORG_ID,
                "isBuiltin": true,
                "createdAt": NOW_ISO,
                "currentState": {
                    "version": 1,
                    "keyEpoch": 1,
                    "keyFingerprint": sample_hash('e'),
                    "stateHash": sample_hash('f'),
                    "memberCount": 1,
                },
            },
        ],
    })
}

fn snapshot_grants_lane() -> Value {
    json!({
        "organizationId": ORG_ID,
        "grants": [{
            "containerId": "ctr-root",
            "subjectType": "group",
            "subjectId": GROUP_ADMINS,
            "userId": Value::Null,
            "groupId": GROUP_ADMINS,
            "signingKeyFingerprint": Value::Null,
            "accessLevel": "admin",
            "parentId": Value::Null,
            "depth": 0,
            "isBuiltin": true,
            "metadataDocumentId": "meta-root",
            "metadataAccessEpoch": 1,
            "metadataAccessStateHash": sample_hash('9'),
            "createdAt": NOW_ISO,
            "updatedAt": NOW_ISO,
        }],
    })
}

pub(crate) fn read_model_snapshot_page(cursor: &str, profile_doc: Option<&str>) -> Value {
    json!({
        "version": 6,
        "organizationId": ORG_ID,
        "mode": "snapshot",
        "hasMore": false,
        "nextCursor": cursor,
        "currentUser": { "isOrgAdmin": true },
        "lanes": {
            "directory": {
                "organizationId": ORG_ID,
                "profileDocumentId": profile_doc,
                "users": [{
                    "userId": USER_ID,
                    "status": "active",
                    "isPersonalOrganizationOwner": true,
                    "isSelf": true,
                    "twoFactorRequired": false,
                    "signingKeyFingerprint": sample_hash('a'),
                    "encapsulationKeyFingerprint": sample_hash('b'),
                    "profileDocumentId": "doc-roster-1",
                    "leaveRequest": Value::Null,
                    "createdAt": NOW_ISO,
                    "joinedAt": NOW_ISO,
                    "updatedAt": NOW_ISO,
                    "disabledAt": Value::Null,
                    "disabledByUserId": Value::Null,
                }],
            },
            "groups": snapshot_groups_lane(),
            "groupMemberships": {
                "organizationId": ORG_ID,
                "groups": [
                    { "groupId": GROUP_ADMINS, "stateHash": sample_hash('d'), "members": [{ "userId": USER_ID, "role": "admin" }] },
                    { "groupId": GROUP_MEMBERS, "stateHash": sample_hash('f'), "members": [{ "userId": USER_ID, "role": "member" }] },
                ],
                "deletedGroupIds": [],
            },
            "grants": snapshot_grants_lane(),
            "organizationPolicy": {
                "organizationId": ORG_ID,
                "currentState": {
                    "version": 1,
                    "keyEpoch": 1,
                    "keyFingerprint": sample_hash('1'),
                    "stateHash": sample_hash('2'),
                    "memberCount": 1,
                },
            },
        },
    })
}

pub(crate) fn org_usage_json(
    org_id: &str,
    blobs: (u64, u64),
    categories: [(u64, u64, u64); 4],
) -> Value {
    let names = [
        "containerMetadata",
        "rosterProfiles",
        "organizationMetadata",
        "user",
    ];
    let breakdown: Vec<Value> = names
        .into_iter()
        .zip(categories)
        .map(|(category, (byte_length, document_count, update_count))| {
            json!({
                "category": category,
                "byteLength": byte_length,
                "documentCount": document_count,
                "updateCount": update_count,
            })
        })
        .collect();
    let doc_bytes: u64 = categories.iter().map(|c| c.0).sum();
    let doc_count: u64 = categories.iter().map(|c| c.1).sum();
    let upd_count: u64 = categories.iter().map(|c| c.2).sum();
    json!({
        "organizationId": org_id,
        "blobs": { "blobCount": blobs.0, "byteLength": blobs.1 },
        "documents": {
            "breakdown": breakdown,
            "byteLength": doc_bytes,
            "documentCount": doc_count,
            "updateCount": upd_count,
        },
        "totalByteLength": blobs.1 + doc_bytes,
    })
}

fn sample_usage_json(org_id: &str) -> Value {
    org_usage_json(
        org_id,
        (2, 500),
        [(100, 1, 1), (200, 1, 2), (50, 1, 1), (650, 3, 5)],
    )
}

#[test]
fn read_model_v6_reconciles_multipage_and_committed_delta() {
    let dir = TempTestDir::new("admin-rm");
    let mut db = open_chacha_db(&dir, "rm.db", 11);
    let clock = FixedClock(1_765_000_000_000);
    let page1 = read_model_snapshot_page("cur-1", Some("doc-org-profile"));
    let delta_page_1 = json!({
        "version": 6,
        "organizationId": ORG_ID,
        "mode": "delta",
        "hasMore": true,
        "nextCursor": "cur-2a",
        "currentUser": { "isOrgAdmin": true },
        "lanes": {
            "grants": page1["lanes"]["grants"],
        },
    });
    let delta_page_2 = json!({
        "version": 6,
        "organizationId": ORG_ID,
        "mode": "delta",
        "hasMore": false,
        "nextCursor": "cur-2",
        "currentUser": { "isOrgAdmin": true },
        "lanes": {
            "grants": page1["lanes"]["grants"],
        },
    });
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &page1),
        json_resp(200, &delta_page_1),
        json_resp(200, &delta_page_2),
    ]);
    let mut client = test_admin_client(&mut http, &clock, USER_ID, "tok-admin");

    // First sync pulls snapshot cur-1.
    let first =
        reconcile_organization_read_model(&mut db, &mut client, ORG_ID, USER_ID, NOW_ISO).unwrap();
    assert!(matches!(
        first,
        OrgReadModelReconcileOutcome::Reconciled {
            pages_applied: 1,
            ..
        }
    ));

    // Second sync pulls 2-page delta cur-1 -> cur-2a -> cur-2.
    let outcome =
        reconcile_organization_read_model(&mut db, &mut client, ORG_ID, USER_ID, NOW_ISO).unwrap();
    let OrgReadModelReconcileOutcome::Reconciled {
        pages_applied,
        snapshot,
    } = outcome
    else {
        panic!("expected Reconciled");
    };
    assert_eq!(pages_applied, 2);
    assert_eq!(snapshot.state.cursor, "cur-2");
    assert_eq!(snapshot.directory_users.len(), 1);
    assert_eq!(snapshot.groups.len(), 2);
    assert_eq!(snapshot.grants.len(), 1);
    drop(client);
    assert!(http.seen[1].url.contains("cursor=cur-1"));
    assert!(http.seen[2].url.contains("cursor=cur-2a"));

    // Apply committed delta matching held cursor cur-2 -> advances to cur-3.
    let delta = json!({
        "version": 6,
        "organizationId": ORG_ID,
        "mode": "delta",
        "hasMore": false,
        "nextCursor": "cur-3",
        "currentUser": { "isOrgAdmin": true },
        "lanes": {
            "directory": {
                "organizationId": ORG_ID,
                "profileDocumentId": "doc-org-profile-2",
                "users": page1["lanes"]["directory"]["users"],
            },
        },
    });
    let applied = apply_committed_read_model_delta(
        &mut db,
        ORG_ID,
        USER_ID,
        "cur-2",
        OrgReadModelPageWire::from_wire(&delta),
        NOW_ISO,
    )
    .unwrap()
    .expect("committed delta should apply");
    assert_eq!(applied.state.cursor, "cur-3");

    // Stale held cursor with a newer delta cursor is safely ignored without mutating local state.
    let mut delta_v4 = delta;
    delta_v4["nextCursor"] = json!("cur-4");
    let ignored = apply_committed_read_model_delta(
        &mut db,
        ORG_ID,
        USER_ID,
        "cur-old",
        OrgReadModelPageWire::from_wire(&delta_v4),
        NOW_ISO,
    )
    .unwrap();
    assert!(ignored.is_none());
}

#[test]
fn read_model_cursor_invalid_retries_snapshot_and_denial_purges() {
    let dir = TempTestDir::new("admin-rm-err");
    let mut db = open_chacha_db(&dir, "rm.db", 12);
    let clock = FixedClock(1_765_000_000_000);
    let snap1 = read_model_snapshot_page("cur-1", None);
    let snap2 = read_model_snapshot_page("cur-reset", None);
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &snap1),
        json_resp(
            400,
            &json!({ "code": "organization_read_model_cursor_invalid", "error": "expired" }),
        ),
        json_resp(200, &snap2),
        json_resp(
            403,
            &json!({ "code": "organization_presentation_access_denied", "error": "denied" }),
        ),
    ]);
    let mut client = test_admin_client(&mut http, &clock, USER_ID, "tok-admin");

    assert!(matches!(
        reconcile_organization_read_model(&mut db, &mut client, ORG_ID, USER_ID, NOW_ISO).unwrap(),
        OrgReadModelReconcileOutcome::Reconciled { .. }
    ));
    // Second call sends cursor=cur-1 -> 400 -> retries without cursor -> applies cur-reset.
    let res =
        reconcile_organization_read_model(&mut db, &mut client, ORG_ID, USER_ID, NOW_ISO).unwrap();
    let OrgReadModelReconcileOutcome::Reconciled { snapshot, .. } = res else {
        panic!("expected Reconciled after cursor reset");
    };
    assert_eq!(snapshot.state.cursor, "cur-reset");

    // Third call gets 403 presentation denied -> records denials and purges local state.
    let denied =
        reconcile_organization_read_model(&mut db, &mut client, ORG_ID, USER_ID, NOW_ISO).unwrap();
    drop(client);
    assert!(http.seen[1].url.contains("cursor=cur-1"));
    assert!(!http.seen[2].url.contains("cursor="));
    assert_eq!(denied, OrgReadModelReconcileOutcome::AccessDenied);
    assert!(
        has_org_presentation_denial(
            &mut db,
            ORG_ID,
            USER_ID,
            OrgPresentationProjection::ReadModel
        )
        .unwrap()
    );
    assert!(
        has_org_presentation_denial(&mut db, ORG_ID, USER_ID, OrgPresentationProjection::Usage)
            .unwrap()
    );
    assert!(load_org_read_model_snapshot(&mut db, ORG_ID).is_err());
}

#[test]
fn read_model_pages_with_an_unknown_status_or_role_are_refused() {
    let page = read_model_snapshot_page("cur-1", None);
    OrgReadModelPageWire::from_wire(&page)
        .parse(ORG_ID)
        .unwrap();
    for field in [
        "/lanes/directory/users/0/status",
        "/lanes/groupMemberships/groups/0/members/0/role",
    ] {
        let mut bad = page.clone();
        *bad.pointer_mut(field).unwrap() = json!("other");
        assert!(
            matches!(
                OrgReadModelPageWire::from_wire(&bad).parse(ORG_ID),
                Err(SyncError::Protocol(_))
            ),
            "{field}"
        );
    }
}

#[test]
fn org_data_usage_sync_and_pending_blob_deletions() {
    let dir = TempTestDir::new("admin-usage");
    let mut db = open_chacha_db(&dir, "usage.db", 13);
    let clock = FixedClock(1_765_000_000_000);

    let mut bad = sample_usage_json(ORG_ID);
    bad["totalByteLength"] = json!(9999);
    assert!(matches!(
        parse_organization_data_usage(&bad),
        Err(SyncError::Protocol(_))
    ));

    let usage = sample_usage_json(ORG_ID);
    for (category, refusal) in [("other", "unknown"), ("containerMetadata", "duplicate")] {
        let mut bad = usage.clone();
        bad["documents"]["breakdown"][1]["category"] = json!(category);
        let err = parse_organization_data_usage(&bad).unwrap_err();
        assert!(err.to_string().contains(refusal), "{err}");
    }
    let pending_page = json!({
        "blobs": [{
            "blobId": "blob-1",
            "organizationId": ORG_ID,
            "byteLength": 4096,
            "status": "eligible",
            "dereferencedAt": NOW_ISO,
            "eligibleAfter": NOW_ISO,
            "reclaimAttemptedAt": Value::Null,
            "prunedAt": Value::Null,
            "objectDeleteAttemptedAt": Value::Null,
        }],
        "nextAfterId": "blob-1",
    });
    let mut http = ScriptedHttp::new(vec![
        json_resp(200, &usage),
        json_resp(200, &pending_page),
        json_resp(
            404,
            &json!({ "code": "organization_presentation_access_denied", "error": "gone" }),
        ),
    ]);
    let mut client = test_admin_client(&mut http, &clock, USER_ID, "tok-admin");
    let synced =
        sync_organization_data_usage(&mut db, &mut client, ORG_ID, USER_ID, NOW_ISO).unwrap();
    assert!(matches!(synced, OrgDataUsageSyncOutcome::Synced(u) if u.total_byte_length == 1500));
    let local = load_local_organization_data_usage(&mut db, ORG_ID, USER_ID)
        .unwrap()
        .unwrap();
    assert_eq!(local.documents.document_count, 6);

    let pbd = list_organization_pending_blob_deletions(
        &mut client,
        ORG_ID,
        &PendingBlobDeletionsQuery {
            cursor: Some("blob-0".to_owned()),
            limit: Some(25),
        },
    )
    .unwrap();
    assert_eq!(pbd.blobs.len(), 1);
    assert_eq!(pbd.blobs[0].status, PendingBlobDeletionStatus::Eligible);

    assert_eq!(
        sync_organization_data_usage(&mut db, &mut client, ORG_ID, USER_ID, NOW_ISO).unwrap(),
        OrgDataUsageSyncOutcome::AccessDenied
    );
    drop(client);
    let organization = format!("{TEST_API_ORIGIN}/organizations/{ORG_ID}");
    assert_eq!(http.seen[0].url, format!("{organization}/data-usage"));
    assert_eq!(
        http.seen[1].url,
        format!("{organization}/blobs/pending-deletion?cursor=blob-0&limit=25")
    );
    assert!(
        load_local_organization_data_usage(&mut db, ORG_ID, USER_ID)
            .unwrap()
            .is_none()
    );
}

#[test]
fn org_device_data_usage_measures_sql_categories_and_deduped_blobs() {
    let dir = TempTestDir::new("admin-dev-usage");
    let mut db = open_chacha_db(&dir, "dev-usage.db", 14);
    let clock = FixedClock(1_765_000_000_000);
    let snap = read_model_snapshot_page("cur-u", Some("doc-org-prof"));
    let mut http = ScriptedHttp::new(vec![json_resp(200, &snap)]);
    let mut client = test_admin_client(&mut http, &clock, USER_ID, "tok-admin");
    reconcile_organization_read_model(&mut db, &mut client, ORG_ID, USER_ID, NOW_ISO).unwrap();

    seed_container(&mut db, "ctr-root", ORG_ID, None, true);
    seed_document_stub(&mut db, "container-metadata", "ctr-root", "meta-root");
    seed_document_stub(&mut db, "documents", "loc-roster", "doc-roster-1");
    seed_document_stub(&mut db, "documents", "loc-org", "doc-org-prof");
    seed_document_stub(&mut db, "documents", "loc-user", "doc-user-1");

    for (loc, doc_id) in [
        ("loc-roster", "doc-roster-1"),
        ("loc-org", "doc-org-prof"),
        ("loc-user", "doc-user-1"),
    ] {
        db.exec(&SqlQuery {
            sql: "INSERT INTO document_projection (local_id, document_id, container_id, organization_id, document_kind, title, updated_at) VALUES (?1, ?2, 'ctr-root', ?3, 'note', 't', ?4)".to_owned(),
            bindings: vec![
                SqlValue::Text(loc.to_owned()),
                SqlValue::Text(doc_id.to_owned()),
                SqlValue::Text(ORG_ID.to_owned()),
                SqlValue::Text(NOW_ISO.to_owned()),
            ],
        })
        .unwrap();
    }
    db.exec(&SqlQuery {
        sql: "UPDATE documents SET document_manifest_bundle = '1234567890' WHERE local_id IN ('ctr-root','loc-roster','loc-org','loc-user')".to_owned(),
        bindings: vec![],
    })
    .unwrap();
    db.exec(&SqlQuery {
        sql: "INSERT INTO document_pending_attachments (local_id, slot_id, name, storage_key, byte_length, content_sha256, created_at) VALUES ('loc-user', 's1', 'a.bin', 'sk-shared', 300, 'aa', ?1)".to_owned(),
        bindings: vec![SqlValue::Text(NOW_ISO.to_owned())],
    })
    .unwrap();
    db.exec(&SqlQuery {
        sql: "INSERT INTO document_attachment_blob_projection (local_id, slot_id, blob_id, storage_key, byte_length, content_sha256, updated_at) VALUES ('loc-user', 's2', 'b1', 'sk-shared', 250, 'aa', ?1)".to_owned(),
        bindings: vec![SqlValue::Text(NOW_ISO.to_owned())],
    })
    .unwrap();

    let dev = measure_organization_device_data_usage(&mut db, ORG_ID).unwrap();
    assert_eq!(dev.documents.document_count, 4);
    assert_eq!(dev.documents.byte_length, 40);
    assert_eq!(dev.blobs.blob_count, 1);
    assert_eq!(dev.blobs.byte_length, 300);
    assert_eq!(dev.total_byte_length, 340);
    assert!(dev.documents.breakdown.iter().any(|b| {
        b.category == OrganizationDocumentUsageCategory::RosterProfiles && b.document_count == 1
    }));
    assert!(dev.documents.breakdown.iter().any(|b| {
        b.category == OrganizationDocumentUsageCategory::OrganizationMetadata
            && b.document_count == 1
    }));
}
