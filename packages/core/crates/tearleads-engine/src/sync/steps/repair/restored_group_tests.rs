//! A file can say of a group what nobody in the organization has signed. A restore
//! takes no policy from it, so the server is asked, and its answer is checked.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{HttpRequest, HttpResponse, SqlQuery, SqlValue, StoragePort};
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_core::pqc::ml_kem1024_keygen;

use crate::admin::policy_history::{PolicyHistoryRead, PolicyHistorySource};
use crate::admin::policy_history_directory::{GroupHistory, GroupHistoryReadStep};
use crate::admin::policy_snapshot::group_policy_ref;
use crate::admin::tests::admin_group_commit_fixtures::{ALICE, ORG, Organization, SIGNED_AT, TEAM};
use crate::backup::prepared_file::PreparedFile;
use crate::sync::mutations::ContainerShareRecipient;
use crate::sync::principal_sync::PrincipalPolicySignerKey;
use crate::sync::tests::sync_container_stale_projection_helpers::opened_with;
use crate::sync::tests::sync_container_test_helpers::{
    DynamicMockHttp, RecordedRequest, authed_mock_client, make_root_plan,
};
use crate::sync::tests::sync_transport_tests::json_resp;
use crate::sync::verified_read::run_verified_read;
use crate::sync::{SyncError, hex_lower};
use crate::test_support::TestRng;

use super::{
    BEFORE, CLOCK, Team, organization_with_team, policy_answer, share_from_the_page, stop,
};

/// A key that nobody in the organization signed for the group.
struct FalseKey {
    public_key: Vec<u8>,
    secret_key: Vec<u8>,
}

impl FalseKey {
    fn new() -> Self {
        let (public_key, secret_key) = ml_kem1024_keygen(&[0x5A; 64]).unwrap();
        Self {
            public_key,
            secret_key,
        }
    }

    fn fingerprint(&self) -> String {
        hex_lower(&sha256_bytes(&self.public_key))
    }

    /// Puts the key into the stored state of the group, under the state's old hash.
    fn put_into(&self, organization: &mut Organization) {
        let changed = organization.storage.exec(&SqlQuery {
            sql: r#"UPDATE "principal_policy_bundles" SET "current_state_json" =
                json_set("current_state_json", '$.encapsulationPublicKey', ?1, '$.keyFingerprint', ?2)
                WHERE "principal_id" = ?3 AND "is_current" = 1"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(encode_canonical_base64(&self.public_key)),
                SqlValue::Text(self.fingerprint()),
                SqlValue::Text(TEAM.to_owned()),
            ],
        });
        assert_eq!(changed.unwrap().rows_affected, 1);
    }
}

impl Team {
    /// Restores `file` on this device, and starts the app again.
    fn restore(&mut self, file: &PreparedFile) {
        let checkpoint = self.verified_version();
        assert!(checkpoint.is_some(), "this device has verified the group");
        file.restore_onto(&mut self.here.storage).unwrap();
        assert_eq!(self.verified_version(), checkpoint);
        self.restart_lane();
    }

    /// Loads the group as the page does, from an honest server. Returns how many
    /// requests that took as well.
    fn load_on_the_page(&mut self) -> (usize, Result<GroupHistory, SyncError>) {
        let groups = self.served[BEFORE].clone();
        self.load_from(|request| policy_answer(&groups, request).unwrap())
    }

    fn load_from(
        &mut self,
        answer: impl FnMut(&HttpRequest) -> HttpResponse,
    ) -> (usize, Result<GroupHistory, SyncError>) {
        let author = &self.alice.author;
        let mut step = GroupHistoryReadStep::new(PolicyHistoryRead {
            organization_id: ORG.to_owned(),
            principal_type: "group".to_owned(),
            principal_id: TEAM.to_owned(),
            source: PolicyHistorySource::Principal {
                pinned_state_hash: Some(self.states[BEFORE].state_hash.clone()),
                stage_id: None,
            },
            signers: vec![PrincipalPolicySignerKey {
                user_id: ALICE.to_owned(),
                signing_key_fingerprint: author.signer_key_fingerprint(),
                signing_public_key: author.signer_public_key.clone(),
            }],
            external_authority: None,
            expected_references: Vec::new(),
            now_epoch_ms: 2_000,
        });
        let mut http = DynamicMockHttp::new(answer);
        let loaded = run_verified_read(
            &mut step,
            &mut self.here.storage,
            &mut authed_mock_client(&mut http, &CLOCK),
            SIGNED_AT,
        );
        (http.requests.len(), loaded)
    }
}

fn restored_with(false_key: &FalseKey) -> Team {
    let mut team = Team::new();
    let mut prepared = organization_with_team();
    false_key.put_into(&mut prepared);
    team.restore(&PreparedFile::of(&mut prepared.storage));
    team
}

/// How many of the sent folder keys open with the real key of the group, and with the
/// false one.
fn opened(team: &Team, sent: &[RecordedRequest], false_key: &FalseKey) -> (usize, usize) {
    let fingerprint = false_key.fingerprint();
    (
        team.opened_by_bob(sent),
        opened_with(sent, &[(&false_key.secret_key, &fingerprint)]),
    )
}

/// The folder keys in a share with the group, see [`opened`].
fn share_with_the_group(team: &mut Team, false_key: &FalseKey) -> (usize, usize) {
    let (_, loaded) = team.load_on_the_page();
    let policy = group_policy_ref(&loaded.unwrap().summary);
    let folder = make_root_plan(&mut TestRng(5), ORG, "ctr-shared-now", &team.alice);
    let groups = &team.served[BEFORE];
    let mut http = DynamicMockHttp::new(|request: &HttpRequest| {
        policy_answer(groups, request).unwrap_or_else(|| stop(&Value::Null))
    });
    let recipient = ContainerShareRecipient::Group {
        policy: &policy,
        access_level: "write",
    };
    let result = share_from_the_page(
        &mut team.lane,
        &mut team.here.storage,
        &mut http,
        &folder.writer_projection,
        &recipient,
    );
    assert!(result.is_err(), "the server keeps what it is sent");
    opened(team, &http.requests, false_key)
}

/// The same for a folder that gets a new key.
fn repair_folder(team: &mut Team, false_key: &FalseKey, id: &str) -> (usize, usize) {
    let folder = team.folder_shared_with(BEFORE, id).needs_key;
    let sent = team.repair(&folder, BEFORE, stop).writes;
    opened(team, &sent, false_key)
}

/// The control: the same steps with a backup that nobody has changed.
#[test]
fn a_folder_is_shared_with_a_group_from_an_honest_backup() {
    let mut team = Team::new();
    let mut honest = organization_with_team();
    team.restore(&PreparedFile::of(&mut honest.storage));
    assert_eq!(share_with_the_group(&mut team, &FalseKey::new()), (1, 0));
}

/// The page shares with what it has loaded, so nothing is sent before the server has
/// answered, and the page hears why.
#[test]
fn a_restored_device_loads_no_group_without_the_server() {
    let mut team = Team::new();
    let (before, held) = team.load_on_the_page();
    assert_eq!(
        (before, held.is_ok()),
        (0, true),
        "this device has the group"
    );
    let mut honest = organization_with_team();
    team.restore(&PreparedFile::of(&mut honest.storage));

    let down = json!({ "error": "unavailable" });
    let (asked, refused) = team.load_from(|_| json_resp(503, &down));
    assert_eq!(asked, 1);
    let err = refused.unwrap_err();
    assert!(err.is_transient_failure(), "{err:?}");

    let (asked, loaded) = team.load_on_the_page();
    assert!(asked > 0 && loaded.is_ok(), "{asked}: {loaded:?}");
    let (again, _) = team.load_on_the_page();
    assert_eq!(again, 0, "it is stored once more");
}

#[test]
fn a_share_gives_no_folder_key_to_a_false_key_from_a_backup() {
    let false_key = FalseKey::new();
    let mut team = restored_with(&false_key);
    assert_eq!(share_with_the_group(&mut team, &false_key), (1, 0));
}

/// The app hands a group that the page has loaded to the running sync.
#[test]
fn a_rekey_gives_no_folder_key_to_a_false_key_from_a_backup() {
    let false_key = FalseKey::new();
    let mut team = restored_with(&false_key);
    let (_, loaded) = team.load_on_the_page();
    team.lane
        .merge_group_policy(group_policy_ref(&loaded.unwrap().summary));
    assert_eq!(repair_folder(&mut team, &false_key, "ctr-rekeyed"), (1, 0));
}

/// Sync reads the stored group without the page.
#[test]
fn a_sync_gives_no_folder_key_to_a_false_key_from_a_backup() {
    let false_key = FalseKey::new();
    let mut team = restored_with(&false_key);
    assert_eq!(repair_folder(&mut team, &false_key, "ctr-synced"), (1, 0));
}
