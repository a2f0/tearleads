//! Policies with more states than the server puts into one answer.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_client::repos::checkpoints::{
    PrincipalPolicyCheckpoint, PrincipalPolicyPin, get_principal_policy_checkpoint,
};
use tearleads_client::repos::principal_history::clear_principal_policy_caches;
use tearleads_client::repos::principal_policy::get_current_principal_policy_bundle;

use crate::admin::policy_mutations::GroupPolicyUpdateContext;
use crate::admin::policy_mutations_grants::build_set_group_container_grant_policy;
use crate::admin::policy_types::SignedPrincipalPolicyOutput;
use crate::admin::tests::admin_policy_tests::snapshot_from_output;
use crate::admin::tests::admin_roster_vouching_fixtures::{MEMBER_GRP, NOW_ISO, ORG_ID};
use crate::test_support::{TempTestDir, TestRng, open_chacha_db};

use crate::sync::SyncError;
use crate::sync::steps::policy::step_policy_warmup::BundleTargetKind;
use crate::sync::steps::policy::step_policy_warmup_pages::{PolicyPage, PolicyRead};
use crate::sync::trust::organization_admins_directory_tests::SignedByAnAdmin;
use crate::sync::trust::organization_admins_tests::{Install, read_on_the_page};

/// An organization whose policy has many states, and a device that is new to it.
pub(in crate::sync) struct LongOrganization {
    pub(in crate::sync) world: SignedByAnAdmin,
    /// The states after the first two.
    pub(in crate::sync) later: Vec<SignedPrincipalPolicyOutput>,
}

impl LongOrganization {
    pub(in crate::sync) fn new(versions: usize) -> Self {
        let world = SignedByAnAdmin::new("policy-pages");
        let later = Vec::new();
        let mut organization = Self { world, later };
        organization.grow_to(versions);
        organization
    }

    pub(in crate::sync) fn grow_to(&mut self, versions: usize) {
        let install = &self.world.install;
        let alice = &install.founder;
        while self.later.len() + 2 < versions {
            let current = self.later.last().unwrap_or(&self.world.directory);
            let admins = &self.world.admins.head;
            let next = install.next_directory(alice, current, &[alice, &install.eve], admins);
            self.later.push(next);
        }
        let first = self.world.install.directory.clone();
        let mut states = vec![&*first, &*self.world.directory];
        states.extend(&self.later);
        self.world.install.serve_directory(&states);
    }

    /// The app starts again and reads the folder. Returns where each request for
    /// the organization's policy started.
    pub(in crate::sync) fn read_after_a_restart(&mut self) -> Vec<usize> {
        let install = &mut self.world.install;
        install.restart();
        install.read_folder();
        let reported = install.reported();
        assert_eq!(reported, [""; 0]);
        cursors(install, "organization", ORG_ID)
    }

    pub(in crate::sync) fn stored_versions(&mut self) -> Option<usize> {
        let db = &mut self.world.install.db;
        let stored = get_current_principal_policy_bundle(db, "organization", ORG_ID).unwrap()?;
        let previous: Vec<Value> = serde_json::from_str(&stored.previous_states_json).unwrap();
        Some(previous.len() + 1)
    }
}

/// The states after which the server was asked to go on. Forgets the requests.
pub(in crate::sync) fn cursors(
    install: &mut Install,
    principal_type: &str,
    id: &str,
) -> Vec<usize> {
    let path = format!("/principals/{principal_type}/{id}/policy");
    let asked = std::mem::take(&mut install.server.requests);
    asked
        .iter()
        .filter_map(|url| url.strip_prefix(&*path))
        .filter(|rest| !rest.starts_with('/'))
        .map(|query| {
            let after = query.split_once("&afterVersion=");
            after.map_or(0, |(_, after)| after.parse().unwrap())
        })
        .collect()
}

#[test]
fn a_group_with_more_states_than_one_answer_holds_is_read() {
    let mut install = Install::new("policy-pages-group", MEMBER_GRP);
    install.on_a_new_device();
    let alice = &install.founder;
    let mut later: Vec<SignedPrincipalPolicyOutput> = Vec::new();
    while later.len() < 34 {
        let current = later.last().unwrap_or(&install.held);
        let current = snapshot_from_output(current, vec![alice.projection("admin")], Vec::new());
        let context = GroupPolicyUpdateContext {
            current: &current,
            external_authority: None,
            signed_at: NOW_ISO,
            container_mutations: None,
        };
        let signer = alice.root_signer();
        let next = build_set_group_container_grant_policy(
            &mut TestRng(77),
            &signer,
            &context,
            "ctr-granted",
            if later.len().is_multiple_of(2) {
                "read"
            } else {
                "write"
            },
        );
        later.push(next.unwrap());
    }
    let held = install.held.clone();
    let mut states = vec![&*held];
    states.extend(&later);
    install.server.register_policy("group", MEMBER_GRP, &states);

    install.read_folder();
    assert_eq!(install.checkpoint(MEMBER_GRP), Some(35));
    assert_eq!(cursors(&mut install, "group", MEMBER_GRP), [0, 32]);
    assert_eq!(install.reported(), [""; 0]);
}

/// The first read takes every page. After that, only new states are read and persisted.
#[test]
fn a_long_history_is_read_once() {
    let mut organization = LongOrganization::new(70);
    assert_eq!(organization.read_after_a_restart(), [0, 32, 64]);
    assert_eq!(organization.stored_versions(), Some(70));
    assert_eq!(organization.read_after_a_restart(), [0]);
    organization.grow_to(73);
    assert_eq!(organization.read_after_a_restart(), [0, 70]);
    // Every verified warmup bundle is now persisted so short and delta histories stay warm.
    assert_eq!(organization.stored_versions(), Some(73));
    assert_eq!(organization.read_after_a_restart(), [0]);
}

/// Damaging either the Merkle-indexed prefix entries or the stored bundle falls back cleanly
/// and replaces the damaged cache on the next sync.
#[test]
fn a_damaged_history_is_read_from_the_first_page_again() {
    let mut organization = LongOrganization::new(70);
    assert_eq!(organization.read_after_a_restart(), [0, 32, 64]);
    let damage_bundle = SqlQuery {
        sql: r#"UPDATE "principal_policy_bundles" SET current_projection_json = '[]'
                WHERE principal_id = ?1"#
            .to_owned(),
        bindings: vec![SqlValue::Text(ORG_ID.to_owned())],
    };
    let _ = organization.world.install.db.exec(&damage_bundle).unwrap();
    let damage_prefix = SqlQuery {
        sql: r#"UPDATE "principal_history_prefixes" SET progress = 'corrupt'
                WHERE organization_id = ?1"#
            .to_owned(),
        bindings: vec![SqlValue::Text(ORG_ID.to_owned())],
    };
    let _ = organization.world.install.db.exec(&damage_prefix).unwrap();
    organization.grow_to(73);
    assert_eq!(organization.read_after_a_restart(), [0, 32, 64]);
    // The new one has taken its place.
    assert_eq!(organization.stored_versions(), Some(73));
    assert_eq!(organization.read_after_a_restart(), [0]);
}

#[test]
fn a_history_that_the_page_stored_is_not_read_again() {
    let mut organization = LongOrganization::new(36);
    let install = &mut organization.world.install;
    let of = ("organization", ORG_ID);
    read_on_the_page(&mut install.db, &mut install.server, &install.founder, of);
    install.server.requests.clear();
    assert_eq!(organization.read_after_a_restart(), [0]);
    organization.grow_to(38);
    assert_eq!(organization.read_after_a_restart(), [0, 36]);
    assert_eq!(organization.stored_versions(), Some(38));
}

/// A state that nobody signed is in the part that only the last answer holds. The
/// server may only be out of date, so the device reads the history again, twice.
#[test]
fn a_long_history_that_is_refused_is_not_stored() {
    let mut organization = LongOrganization::new(70);
    let install = &mut organization.world.install;
    for served in install.server.pinned_policies.values_mut() {
        if let Some(state) = served.pointer_mut("/previousStates/67/state") {
            state["signedAt"] = json!("2026-01-01T00:00:00.000Z");
        }
    }
    install.restart();
    let read = install.read_folder_while(|_, _| ());
    assert!(matches!(read, Err(SyncError::Keying(_))), "{read:?}");
    assert_eq!(install.reported(), [ORG_ID]);
    let asked = cursors(install, "organization", ORG_ID);
    assert_eq!(asked, [0, 32, 64].repeat(3));
    assert_eq!(organization.stored_versions(), None);
}

/// Someone changes the organization after the first answer. The server still has
/// the state that the device asks for, or it has not.
#[test]
fn an_organization_that_changes_between_two_answers_is_no_incident() {
    for (has_the_old_state, expected) in [(true, vec![0, 32]), (false, vec![0, 32, 0, 32])] {
        let mut organization = LongOrganization::new(35);
        let path = format!("/principals/organization/{ORG_ID}/policy");
        let newer = organization.world.install.server.policies[&path].clone();
        let _ = organization.later.pop();
        organization.grow_to(34);
        let install = &mut organization.world.install;
        let mut asked = 0;
        let read = install.read_folder_while(|server, url| {
            if url.contains("/principals/organization/") {
                asked += 1;
                if asked == 2 {
                    let _ = server.policies.insert(path.clone(), newer.clone());
                    if !has_the_old_state {
                        server.pinned_policies.clear();
                    }
                }
            }
        });
        read.unwrap();
        assert_eq!(cursors(install, "organization", ORG_ID), expected);
        assert_eq!(install.checkpoint(MEMBER_GRP), Some(2));
        assert_eq!(install.reported(), [""; 0]);
    }
}

fn page(head: char, version: usize, states: usize, next: Option<usize>) -> Value {
    json!({
        "currentState": { "stateHash": head.to_string().repeat(64), "version": version },
        "previousStates": vec![json!({}); states],
        "historyPage": { "nextAfterVersion": next },
    })
}

/// Feeds `answers` to a read until it is refused. Returns how many it took, and why.
fn refused_after(answers: impl Iterator<Item = Value>) -> (usize, String) {
    let dir = TempTestDir::new("policy-pages-refused");
    let mut db = open_chacha_db(&dir, "engine.db", 0x23);
    let organization_id = ORG_ID.to_owned();
    let mut read = Box::new(PolicyRead::new(
        BundleTargetKind::Organization { organization_id },
        PrincipalPolicyCheckpoint {
            principal_type: "organization".to_owned(),
            principal_id: ORG_ID.to_owned(),
            organization_id: ORG_ID.to_owned(),
            pin: PrincipalPolicyPin::OwnerOnly,
        },
    ));
    for (index, answer) in answers.enumerate() {
        read = match read.add(&mut db, answer) {
            Ok(PolicyPage::More(read, _)) => read,
            Ok(PolicyPage::Whole(..)) => panic!("answer {index} completed the policy"),
            // No refusal of a signature, so no incident.
            Err(SyncError::Protocol(reason)) => return (index + 1, reason),
            Err(err) => panic!("{err:?}"),
        };
    }
    panic!("the server ran out of answers")
}

#[test]
fn a_server_cannot_keep_a_device_reading() {
    let endless = (1..).map(|index| page('a', 1_000_000, 1, Some(index)));
    let (answers, reason) = refused_after(endless);
    assert!(reason.contains("too many pages"), "{reason}");
    assert_eq!(answers, 512);

    let restless = ['a', 'b', 'c', 'd', 'e', 'f', 'a', 'b'];
    let (answers, reason) =
        refused_after(restless.map(|it| page(it, 50, 32, Some(32))).into_iter());
    assert!(reason.contains("changed each time"), "{reason}");
    assert_eq!(answers, 6);

    for (malformed, why) in [
        (page('a', 50, 31, Some(32)), "a state is missing"),
        (page('a', 50, 0, Some(0)), "no state came"),
        (page('a', 32, 32, Some(32)), "the cursor is past the head"),
        (page('z', 50, 32, Some(32)), "the head has no hash"),
    ] {
        let (answers, reason) = refused_after([malformed].into_iter());
        assert!(reason.contains("malformed"), "{why}: {reason}");
        assert_eq!(answers, 1);
    }
}

/// Damage inside `previous_states_json` passes the head-hash check and causes
/// multi-page sync to splice the damaged states on every retry. Clearing the
/// derived principal policy caches (as Rebuild Sync State does) drops the
/// damaged cache while keeping the monotonic checkpoint so a rollback is still
/// refused and an honest server answer recovers from page 1.
#[test]
fn clearing_policy_caches_recovers_damaged_earlier_states_and_keeps_checkpoint() {
    let mut organization = LongOrganization::new(70);
    assert_eq!(organization.read_after_a_restart(), [0, 32, 64]);
    assert_eq!(organization.stored_versions(), Some(70));

    // Corrupt an earlier state inside `principal_history_entries` AND
    // `previous_states_json`: Merkle-verified prefix resume detects the tampered
    // entry and falls back cleanly from page 1 instead of bricking sync.
    {
        let db = &mut organization.world.install.db;
        let stored = get_current_principal_policy_bundle(db, "organization", ORG_ID)
            .unwrap()
            .unwrap();
        let mut previous: Vec<Value> = serde_json::from_str(&stored.previous_states_json).unwrap();
        previous[5]["state"]["signedAt"] = json!("2026-01-01T00:00:00.000Z");
        let _ = db
            .exec(&SqlQuery {
                sql: r#"UPDATE "principal_policy_bundles"
                        SET "previous_states_json" = ?1
                        WHERE "principal_type" = 'organization' AND "principal_id" = ?2"#
                    .to_owned(),
                bindings: vec![
                    SqlValue::Text(Value::Array(previous).to_string()),
                    SqlValue::Text(ORG_ID.to_owned()),
                ],
            })
            .unwrap();
        let _ = db
            .exec(&SqlQuery {
                sql: r#"UPDATE "principal_history_entries"
                        SET "entry_json" = '{"corrupt":true}'
                        WHERE "organization_id" = ?1 AND "entry_json" LIKE '%"version":6%'"#
                    .to_owned(),
                bindings: vec![SqlValue::Text(ORG_ID.to_owned())],
            })
            .unwrap();
    }

    // Even with damaged local caches, Merkle-verified resume detects the damage,
    // falls back to page 1, and heals cleanly without logging a security incident.
    organization.grow_to(71);
    organization.world.install.server.requests.clear();
    organization.world.install.restart();
    organization.world.install.read_folder();
    assert_eq!(
        cursors(&mut organization.world.install, "organization", ORG_ID),
        [0, 32, 64]
    );
    assert_eq!(organization.stored_versions(), Some(71));
    assert_eq!(organization.world.install.reported(), [""; 0]);

    // Simulate Rebuild Sync State clearing SQLite + live group policy caches.
    assert_eq!(
        clear_principal_policy_caches(&mut organization.world.install.db, None).unwrap(),
        None
    );
    organization.world.install.lane.clear_group_policies();
    assert_eq!(organization.stored_versions(), None);
    let cp =
        get_principal_policy_checkpoint(&mut organization.world.install.db, "organization", ORG_ID)
            .unwrap()
            .unwrap();
    assert!(matches!(
        cp.pin,
        PrincipalPolicyPin::Pinned { version: 71, .. }
    ));
    assert_eq!(organization.world.install.reported(), [""; 0]);

    // Anti-rollback: serving version 69 (below preserved checkpoint 71) MUST still be refused.
    {
        let install = &mut organization.world.install;
        let first = install.directory.clone();
        let mut rolled_back = vec![&*first, &*organization.world.directory];
        rolled_back.extend(&organization.later[..67]);
        assert_eq!(rolled_back.len(), 69);
        install.serve_directory(&rolled_back);
        install.restart();
        let rollback = install.read_folder_while(|_, _| ());
        assert!(
            matches!(rollback, Err(SyncError::Keying(_))),
            "{rollback:?}"
        );
        assert_eq!(install.reported(), [ORG_ID]);
    }
    assert_eq!(organization.stored_versions(), None);

    // Honest 73-version policy now recovers cleanly from page 1, records no new
    // incident, caches version 73, and advances the checkpoint to 73.
    organization.grow_to(73);
    organization.world.install.server.requests.clear();
    organization.world.install.restart();
    organization.world.install.read_folder();
    assert_eq!(organization.world.install.reported(), [ORG_ID]);
    assert_eq!(
        cursors(&mut organization.world.install, "organization", ORG_ID),
        [0, 32, 64]
    );
    assert_eq!(organization.stored_versions(), Some(73));
    let cp_after =
        get_principal_policy_checkpoint(&mut organization.world.install.db, "organization", ORG_ID)
            .unwrap()
            .unwrap();
    assert!(matches!(
        cp_after.pin,
        PrincipalPolicyPin::Pinned { version: 73, .. }
    ));
    organization.world.install.restart();
    organization.world.install.read_folder();
    assert_eq!(
        cursors(&mut organization.world.install, "organization", ORG_ID),
        [0]
    );
    assert_eq!(organization.world.install.reported(), [ORG_ID]);
}

#[test]
fn short_policy_warmup_persists_bundles_v2_prefixes_and_organization_directories() {
    use crate::admin::policy_history::principal_history_scope_id;
    use crate::admin::policy_history_resume::parse_history_prefix_progress_v2;
    use tearleads_client::repos::principal_history::{
        get_principal_history_prefix, max_cached_organization_directory_version,
        read_organization_policy_directories_range,
    };

    let mut world = SignedByAnAdmin::new("warmup-short-persist");
    world.install.restart();
    world.install.read_folder();
    assert_eq!(world.install.reported(), [""; 0]);

    let db = &mut world.install.db;
    assert!(
        get_current_principal_policy_bundle(db, "organization", ORG_ID)
            .unwrap()
            .is_some(),
        "short warmup must persist organization policy bundle"
    );
    assert!(
        get_current_principal_policy_bundle(db, "group", MEMBER_GRP)
            .unwrap()
            .is_some(),
        "short warmup must persist group policy bundle"
    );
    for (kind, id) in [("organization", ORG_ID), ("group", MEMBER_GRP)] {
        let scope = principal_history_scope_id(kind, id);
        let prefix = get_principal_history_prefix(db, &scope)
            .unwrap()
            .unwrap_or_else(|| panic!("missing prefix for {scope}"));
        assert!(
            parse_history_prefix_progress_v2(&prefix.progress).is_some(),
            "expected format-v2 prefix for {scope}"
        );
    }
    assert_eq!(
        max_cached_organization_directory_version(db, ORG_ID).unwrap(),
        Some(2)
    );
    let dirs = read_organization_policy_directories_range(db, ORG_ID, 1, 10).unwrap();
    assert_eq!(dirs.len(), 1);
    assert_eq!(dirs[0].version, 2);
}
