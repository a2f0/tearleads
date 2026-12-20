//! The check of a root also reads the policies of the groups that the root names.
//! A policy that cannot be read says nothing about the root.

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::containers::upsert_container;
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::sync::mutations::GroupPrincipalPolicyRef;

use crate::WasmEngineState;
use crate::host_bridge::{HostRng, HostStoragePort};
use crate::test_host::NativeCallbackHost;
use crate::tests_child_projection_fixtures::{
    Reader, build_shared_container_fixture, projection_batch,
};
use crate::tests_live_sync::{ORG_ID, USER_ID, setup_authed_engine};
use crate::tests_live_sync_fixtures::{LiveActor, call_ok, deliver_http_json, find_http_effect};
use crate::tests_session_root::{
    answer_projection, ask_root, name_root, pin_identity, remote_root_row, replay_step, root_batch,
    root_incidents,
};
use crate::tests_session_root_answers::{BOBS_ORG, SHARED, engine_that_lists_bobs_root};

const GROUP_ID: &str = "88888888-8888-4888-8888-888888888888";

/// A root to check, and who signed it.
struct Check {
    host: NativeCallbackHost,
    state: WasmEngineState,
    founder: LiveActor,
    organization_id: &'static str,
    owner: Option<&'static str>,
}

/// The user's own root, then that of the organization the page is in, then that
/// of another one.
fn checks() -> [Check; 3] {
    let (host, mut state, actor) = setup_authed_engine(true);
    pin_identity(&host, &actor, IdentityPinProvenance::SelfPin);
    let row = remote_root_row(SHARED, ORG_ID);
    upsert_container(&mut HostStoragePort::new(&host), &row).unwrap();
    name_root(&mut state, SHARED);
    let own = Check {
        host,
        state,
        founder: actor,
        organization_id: ORG_ID,
        owner: Some(USER_ID),
    };
    let listed = |declared| {
        let (host, state, founder) = engine_that_lists_bobs_root(declared);
        Check {
            host,
            state,
            founder,
            organization_id: BOBS_ORG,
            owner: None,
        }
    };
    [own, listed(BOBS_ORG), listed(ORG_ID)]
}

impl Check {
    /// The root, shared with a group whose policy this install has not read.
    fn root_with_a_group(&self) -> Value {
        let key = &self.founder.target;
        let group = GroupPrincipalPolicyRef {
            principal_id: GROUP_ID.to_owned(),
            version: 1,
            key_epoch: 1,
            state_hash: "c".repeat(64),
            key_fingerprint: key.key_fingerprint.clone(),
            encapsulation_public_key_b64: encode_canonical_base64(&key.public_key),
            member_user_ids: vec![key.user_id.clone()],
            historical_heads: Vec::new(),
        };
        let root = build_shared_container_fixture(
            &mut HostRng::new(&self.host),
            self.organization_id,
            SHARED,
            None,
            None,
            &self.founder.author,
            &[Reader::Admin(key), Reader::Group(&group, "admin")],
        );
        projection_batch(self.organization_id, &[&root])
    }

    fn known_root(&self) -> Option<String> {
        ask_root(&self.host, self.organization_id, self.owner).root_container_id
    }
}

#[test]
fn a_policy_that_cannot_be_read_leaves_the_root_to_be_checked_again() {
    for status in [Some(403), Some(404), Some(503), None] {
        for mut check in checks() {
            let case = format!("{status:?} in {}, {:?}", check.organization_id, check.owner);
            let root = check.root_with_a_group();
            let step = replay_step(&check.host, &mut check.state);
            let asked = answer_projection(&check.host, &mut check.state, &step, 200, &root);
            let (id, _, url, _) = find_http_effect(&asked).expect(&case);
            assert!(url.contains(&format!("/principals/group/{GROUP_ID}/policy")));
            let _ = match status {
                Some(status) => {
                    let refusal = json!({ "error": "not now" });
                    deliver_http_json(&check.host, &mut check.state, id, status, &refusal)
                }
                None => call_ok(
                    &check.host,
                    &mut check.state,
                    "syncDeliverHttpError",
                    &json!({ "requestId": id, "message": "Failed to fetch" }),
                ),
            };
            assert_eq!(check.known_root(), None, "{case}");
            assert_eq!(root_incidents(&check.host).len(), 0, "{case}");

            // Nobody signs in, restarts or switches.
            check.host.advance_ms(60_000);
            let again = call_ok(&check.host, &mut check.state, "syncStep", &json!({}));
            let plain = root_batch(&check.host, check.organization_id, SHARED, &check.founder);
            let _ = answer_projection(&check.host, &mut check.state, &again, 200, &plain);
            assert_eq!(check.known_root().as_deref(), Some(SHARED), "{case}");
        }
    }
}
