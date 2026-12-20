#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::json;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::device_enrollments::{
    DeviceEnrollmentStatus, UserDeviceEnrollment, save_user_device_enrollment,
};
use tearleads_client::sync::purge_ids::{PurgeReplacementDomain, derive_purge_replacement_id};
use tearleads_core::keying::base64::encode_canonical_base64;

use crate::host_bridge::HostStoragePort;
use crate::tests_remote_auth_ops::{call_ok, call_raw, setup_sync};

const ORIGIN: &str = "https://api.example";
const OLD_ORG: &str = "11111111-1111-4111-8111-111111111111";
const NEW_ORG: &str = "22222222-2222-4222-8222-222222222222";
const OLD_ROOT: &str = "33333333-3333-4333-8333-333333333333";
const NEW_ROOT: &str = "55555555-5555-4555-8555-555555555555";
const USER_ID: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOW_ISO: &str = "2026-04-02T12:00:00.000Z";

pub(crate) fn enroll_test_device<H: crate::host_bridge::EngineHostCallbacks>(
    host: &H,
    user_id: &str,
    epoch_secret: &[u8; 32],
) {
    let mut storage = HostStoragePort::new(host);
    let _ = save_user_device_enrollment(
        &mut storage,
        &UserDeviceEnrollment {
            identity_trust_domain: ORIGIN.to_owned(),
            user_id: user_id.to_owned(),
            status: DeviceEnrollmentStatus::Enrolled,
            device_id: "dev-1".to_owned(),
            signing_public_key: encode_canonical_base64(&[1_u8; 32]),
            signing_private_key: encode_canonical_base64(&[2_u8; 32]),
            encapsulation_public_key: encode_canonical_base64(&[3_u8; 32]),
            encapsulation_secret_key: encode_canonical_base64(&[4_u8; 32]),
            key_epoch_secrets: json!([encode_canonical_base64(epoch_secret)]).to_string(),
            chain_version: 1,
            chain_state_hash: "a".repeat(64),
            updated_at: NOW_ISO.to_owned(),
        },
        false,
    )
    .unwrap();
}

#[test]
fn clear_remote_sync_state_fails_closed_without_enrollment_and_rebinds_when_enrolled() {
    let (host, mut state) = setup_sync(true);
    let _ = call_ok(
        &host,
        &mut state,
        "upsertContainer",
        &json!({
            "id": OLD_ROOT,
            "organizationId": OLD_ORG,
            "displayName": "Old Root",
        }),
    );
    let _ = call_ok(
        &host,
        &mut state,
        "saveDocument",
        &json!({
            "localId": "note-1",
            "documentKind": "note",
            "containerId": OLD_ROOT,
            "organizationId": OLD_ORG,
            "runtimePeerSeed": "seed-1",
            "title": "Surviving Note",
            "text": "Preserved across purge",
        }),
    );

    // 1) Replacement fails closed when the user has no enrolled device key epoch secret.
    let denied = call_raw(
        &host,
        &mut state,
        "clearRemoteSyncState",
        &json!({
            "organizationId": OLD_ORG,
            "replacement": {
                "organizationId": NEW_ORG,
                "rootContainerId": NEW_ROOT,
                "userId": USER_ID,
            },
            "nowIso": NOW_ISO,
        }),
    );
    assert_eq!(denied["ok"], false);
    assert_eq!(denied["code"], "enrollment_required");

    // 2) Enroll device with a 32-byte key_epoch_secrets[0] and retry replacement reset.
    let epoch_secret = [0x42_u8; 32];
    enroll_test_device(&host, USER_ID, &epoch_secret);

    let before_revs = call_ok(&host, &mut state, "listSliceRevisions", &json!({}));
    let res = call_ok(
        &host,
        &mut state,
        "clearRemoteSyncState",
        &json!({
            "organizationId": OLD_ORG,
            "replacement": {
                "organizationId": NEW_ORG,
                "rootContainerId": NEW_ROOT,
                "userId": USER_ID,
            },
            "nowIso": NOW_ISO,
        }),
    );
    assert_eq!(res["resetContainerCount"], 1);
    assert_eq!(res["resetDocumentCount"], 1);
    assert_eq!(res["queuedContainerCreateCount"], 1);
    assert_eq!(res["queuedDocumentUpdateCount"], 1);

    let after_revs = call_ok(&host, &mut state, "listSliceRevisions", &json!({}));
    assert_ne!(before_revs, after_revs);

    // Confirm remapped container ID exists under NEW_ORG with parent NEW_ROOT.
    let derived_root = derive_purge_replacement_id(
        PurgeReplacementDomain::Container,
        NEW_ORG,
        OLD_ROOT,
        &epoch_secret,
    )
    .unwrap();
    let mut storage = HostStoragePort::new(&host);
    let row = storage
        .exec(&SqlQuery {
            sql: r#"SELECT "parent_id", "organization_id" FROM "containers" WHERE "id" = ?1"#
                .to_owned(),
            bindings: vec![SqlValue::Text(derived_root)],
        })
        .unwrap();
    assert_eq!(
        row.rows[0].columns.get("parent_id"),
        Some(&SqlValue::Text(NEW_ROOT.to_owned()))
    );
    assert_eq!(
        row.rows[0].columns.get("organization_id"),
        Some(&SqlValue::Text(NEW_ORG.to_owned()))
    );
}
