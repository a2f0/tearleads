//! Native subscription restore provisioning tests for [`provision_organization`]:
//! - `nativeSubscriptionRestore` is emitted on the wire ONLY when set.
//! - The attempt is retained after both transient failures and 200 OK until
//!   `remove_native_restore_provisioning_attempt` runs after claim confirmation.
//! - Retrying replays the exact same organization; a restore after completion
//!   starts a fresh organization.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{
    HttpMethod, HttpPort, HttpRequest, HttpResponse, PortError, SqlQuery, SqlValue, StoragePort,
};
use tearleads_client::repos::documents::list_document_container_links;
use tearleads_client::repos::org_ops::get_org_provisioning_attempt;

use super::auth_device_enrollment_tests::{StatefulDeviceChainHttp, gen_root_keys};
use crate::admin::http::AdminHttpClient;
use crate::admin::org_create::remove_native_restore_provisioning_attempt;
use crate::auth::derive_registration_organization_id;
use crate::auth::device_enrollment::{DeviceEnrollmentOutcome, EnrollUserDeviceInput};
use crate::auth::register::{ProvisionOrganizationInput, provision_organization};
use crate::blobs::PureRustBulkCrypto;
use crate::sync::SyncError;
use crate::sync::tests::sync_container_test_helpers::{SplitMixRng, authed_mock_client};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::test_support::{FixedClock, TempTestDir, TestRng, open_chacha_db};

const USER: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOW: &str = "2026-06-03T00:00:00.000Z";
const CLOCK: FixedClock = FixedClock(1_765_000_000_000);

struct RestoreOrgServer {
    chain: StatefulDeviceChainHttp,
    requests: Vec<Value>,
    fail_next: bool,
}

impl RestoreOrgServer {
    fn new() -> Self {
        Self {
            chain: StatefulDeviceChainHttp::new(),
            requests: Vec::new(),
            fail_next: false,
        }
    }
}

impl HttpPort for RestoreOrgServer {
    fn send(&mut self, request: &HttpRequest) -> Result<HttpResponse, PortError> {
        if request.method == HttpMethod::Post && request.url.ends_with("/organizations") {
            let body: Value = serde_json::from_slice(&request.body).unwrap();
            self.requests.push(body.clone());
            if self.fail_next {
                self.fail_next = false;
                return Ok(json_resp(503, &json!({ "error": "temporary outage" })));
            }
            let mut answer = json!({
                "organizationId": body["organizationId"],
                "organizationMetadataContainerId": "12121212-1212-4121-8121-121212121212",
                "rootBundleDigest": "a".repeat(64),
                "rootContainerId": body["rootContainerId"],
                "rootMetadataAccessEpoch": 1,
                "rootMetadataAccessStateHash": "b".repeat(64),
                "rootMetadataDocumentId": body["rootContainerId"],
                "userId": USER,
            });
            if let Some(signed) = body.get("replacementAuthorization") {
                answer["rootMetadataAccessStateHash"] = signed["rootManifestHash"].clone();
                answer["rootMetadataDocumentId"] = signed["rootMetadataDocumentId"].clone();
                answer["replacementAuthorization"] = signed.clone();
            }
            return Ok(json_resp(200, &answer));
        }
        self.chain.send(request)
    }
}

fn setup(
    name: &str,
) -> (
    TempTestDir,
    tearleads_sqlite::NativeSqliteConnection,
    RestoreOrgServer,
) {
    let dir = TempTestDir::new(name);
    let mut db = open_chacha_db(&dir, "restore.db", 0x41);
    let mut server = RestoreOrgServer::new();
    let mut rng = TestRng(73);
    let root = gen_root_keys(&mut rng);
    let enrolled = server.chain.seed_genesis_for_db(
        &mut db,
        "https://api.tearleads.test",
        &mut rng,
        &EnrollUserDeviceInput {
            user_id: USER,
            root_keys: &root,
            label: None,
            descriptor: None,
            now_iso: NOW,
        },
    );
    assert!(matches!(enrolled, DeviceEnrollmentOutcome::Enrolled { .. }));
    (dir, db, server)
}

#[test]
fn ordinary_provision_omits_restore_flag_and_clears_attempt_on_success() {
    let (_dir, mut db, mut server) = setup("org-provision-ordinary");
    let client = authed_mock_client(&mut server, &CLOCK);
    let input = ProvisionOrganizationInput {
        user_id: USER,
        organization_profile_name: Some("Ordinary Org"),
        roster_profile_nickname: None,
        system_containers: &[],
        replaces_organization_id: None,
        native_subscription_restore: false,
        now_iso: NOW,
    };
    let created = provision_organization(
        &mut db,
        &mut AdminHttpClient::from_sync_client(client),
        &PureRustBulkCrypto,
        &mut SplitMixRng(11),
        &input,
    )
    .unwrap();
    let sent = &server.requests[0];
    assert!(sent.get("nativeSubscriptionRestore").is_none());
    let personal = derive_registration_organization_id(&created.root_container_id);
    assert_ne!(
        created.organization_id, personal,
        "it is not the personal one"
    );
    assert!(
        get_org_provisioning_attempt(&mut db, &created.organization_id)
            .unwrap()
            .is_none()
    );
    assert!(
        get_org_provisioning_attempt(&mut db, &format!("native-subscription-restore:{USER}"))
            .unwrap()
            .is_none()
    );

    // A listing names a note by its server id. Without a link under that id, the
    // device would read the heads of the notes that it has just made itself.
    let query = SqlQuery {
        sql: r#"SELECT document_id FROM "documents" WHERE app_kind = 'documents'"#.to_owned(),
        bindings: Vec::new(),
    };
    let profiles = db.exec(&query).unwrap().rows;
    assert_eq!(profiles.len(), 2);
    for profile in profiles {
        let Some(SqlValue::Text(id)) = profile.columns.get("document_id") else {
            panic!("{profile:?}");
        };
        let links = list_document_container_links(&mut db, id).unwrap();
        assert_eq!(links.len(), 1, "{id}");
    }
}

#[test]
fn native_restore_provision_replays_until_removed_then_starts_fresh() {
    let (_dir, mut db, mut server) = setup("org-provision-native-restore");
    let restore_key = format!("native-subscription-restore:{USER}");
    let input = ProvisionOrganizationInput {
        user_id: USER,
        organization_profile_name: Some("Restored Subscription"),
        roster_profile_nickname: None,
        system_containers: &[],
        replaces_organization_id: None,
        native_subscription_restore: true,
        now_iso: NOW,
    };

    // 1. Transient 503 retains the durable attempt with nativeSubscriptionRestore: true.
    server.fail_next = true;
    let first_err = provision_organization(
        &mut db,
        &mut AdminHttpClient::from_sync_client(authed_mock_client(&mut server, &CLOCK)),
        &PureRustBulkCrypto,
        &mut SplitMixRng(101),
        &input,
    );
    assert!(matches!(
        first_err, Err(SyncError::HttpStatus(http)) if http.status == 503));
    assert_eq!(server.requests[0]["nativeSubscriptionRestore"], true);
    let stored = get_org_provisioning_attempt(&mut db, &restore_key)
        .unwrap()
        .expect("restore attempt must persist after 503");
    assert!(stored.creation_intent.is_none());

    // 2. Retry with different RNG seed replays the exact same org and STILL retains
    //    the attempt until server claim confirmation triggers removal.
    let second = provision_organization(
        &mut db,
        &mut AdminHttpClient::from_sync_client(authed_mock_client(&mut server, &CLOCK)),
        &PureRustBulkCrypto,
        &mut SplitMixRng(202),
        &input,
    )
    .unwrap();
    assert_eq!(second.organization_id, stored.organization_id);
    assert_eq!(server.requests[1]["organizationId"], stored.organization_id);
    assert_eq!(server.requests[1]["nativeSubscriptionRestore"], true);
    assert!(
        get_org_provisioning_attempt(&mut db, &restore_key)
            .unwrap()
            .is_some(),
        "attempt must remain until claim confirmation removes it"
    );

    // 3. A third call before removal (e.g. claim failed) still returns the same org.
    let third = provision_organization(
        &mut db,
        &mut AdminHttpClient::from_sync_client(authed_mock_client(&mut server, &CLOCK)),
        &PureRustBulkCrypto,
        &mut SplitMixRng(303),
        &input,
    )
    .unwrap();
    assert_eq!(third.organization_id, stored.organization_id);
    assert_eq!(server.requests[2]["organizationId"], stored.organization_id);

    // 4. Mismatched org id refuses without deleting the stored attempt.
    assert!(
        remove_native_restore_provisioning_attempt(
            &mut db,
            USER,
            "99999999-9999-4999-8999-999999999999"
        )
        .is_err()
    );
    assert!(
        get_org_provisioning_attempt(&mut db, &restore_key)
            .unwrap()
            .is_some()
    );

    // 5. Matching removal clears the attempt; a subsequent restore creates a fresh org.
    assert!(
        remove_native_restore_provisioning_attempt(&mut db, USER, &stored.organization_id).unwrap()
    );
    assert!(
        get_org_provisioning_attempt(&mut db, &restore_key)
            .unwrap()
            .is_none()
    );
    let next = provision_organization(
        &mut db,
        &mut AdminHttpClient::from_sync_client(authed_mock_client(&mut server, &CLOCK)),
        &PureRustBulkCrypto,
        &mut SplitMixRng(404),
        &input,
    )
    .unwrap();
    assert_ne!(next.organization_id, stored.organization_id);
    assert_eq!(server.requests[3]["nativeSubscriptionRestore"], true);
}

/// Every device of the user can tell the new personal organization by its ids.
#[test]
fn a_replacement_of_the_personal_organization_derives_its_id_from_the_root() {
    let (_dir, mut db, mut server) = setup("org-provision-replacement");
    let input = ProvisionOrganizationInput {
        user_id: USER,
        organization_profile_name: Some("Personal"),
        roster_profile_nickname: None,
        system_containers: &[],
        replaces_organization_id: Some("11111111-1111-4111-8111-111111111111"),
        native_subscription_restore: false,
        now_iso: NOW,
    };
    let created = provision_organization(
        &mut db,
        &mut AdminHttpClient::from_sync_client(authed_mock_client(&mut server, &CLOCK)),
        &PureRustBulkCrypto,
        &mut SplitMixRng(606),
        &input,
    )
    .unwrap();
    assert_eq!(
        created.organization_id,
        derive_registration_organization_id(&created.root_container_id)
    );
    assert_eq!(
        server.requests[0]["organizationId"],
        created.organization_id
    );
}

#[test]
fn native_restore_cannot_combine_with_purged_replacement() {
    let (_dir, mut db, mut server) = setup("org-provision-restore-conflict");
    let input = ProvisionOrganizationInput {
        user_id: USER,
        organization_profile_name: Some("Conflict"),
        roster_profile_nickname: None,
        system_containers: &[],
        replaces_organization_id: Some("11111111-1111-4111-8111-111111111111"),
        native_subscription_restore: true,
        now_iso: NOW,
    };
    let err = provision_organization(
        &mut db,
        &mut AdminHttpClient::from_sync_client(authed_mock_client(&mut server, &CLOCK)),
        &PureRustBulkCrypto,
        &mut SplitMixRng(505),
        &input,
    )
    .unwrap_err();
    assert!(
        err.to_string()
            .contains("nativeSubscriptionRestore cannot be combined"),
        "{err}"
    );
    assert_eq!(server.requests, [] as [Value; 0]);
}
