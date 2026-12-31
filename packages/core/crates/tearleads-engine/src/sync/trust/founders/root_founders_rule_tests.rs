//! What the founder rule compares, by itself and without a server.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use serde_json::{Value, json};
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, advance_access_manifest_checkpoint,
};
use tearleads_client::repos::principal_policy::{
    PrincipalPolicyBundle, save_current_principal_policy_bundle,
};
use tearleads_core::keying::KeyingVerificationCode;
use tearleads_sqlite::NativeSqliteConnection;

use crate::sync::SyncError;
use crate::sync::recipient_checkpoints::Recipient;
use crate::sync::root_founders::{Founders, check_organization};
use crate::sync::tests::sync_container_stale_projection_helpers::assert_refused;
use crate::sync::tests::sync_container_test_helpers::{UserActor, make_root_plan};
use crate::sync::trust::served_organization::ServedProjectionRef;
use crate::test_support::{TempTestDir, TestRng, open_chacha_db, seed_founder};

const ORG: &str = "org-1";
const ROOT: &str = "ctr-root";

/// Alice's device, and a root folder that Eve made in `ORG`.
struct Device {
    db: NativeSqliteConnection,
    alice: UserActor,
    eves: Value,
    _dir: TempTestDir,
}

impl Device {
    fn new(name: &str) -> Self {
        let mut rng = TestRng(61);
        let [alice, eve] = ["alice", "eve"].map(|id| UserActor::new(&mut rng, ORG, id, "dev"));
        let dir = TempTestDir::new(name);
        Self {
            db: open_chacha_db(&dir, "engine.db", 0x42),
            alice,
            eves: make_root_plan(&mut rng, ORG, ROOT, &eve).writer_projection,
            _dir: dir,
        }
    }

    fn judge(&mut self) -> Result<(), SyncError> {
        let founders = Founders::known_to(&self.alice.author, false);
        check_organization(
            &mut self.db,
            &founders,
            ServedProjectionRef::from_wire(&self.eves),
        )
    }
}

/// It was accepted before this rule came, and the user may have written in it.
#[test]
fn a_root_that_this_device_knows_is_left_alone() {
    let mut device = Device::new("rule-known");
    seed_founder(&mut device.db, ORG, "carol");
    let code = KeyingVerificationCode::SignerMismatch;
    assert_refused("new", device.judge(), code);

    let root = &device.eves["path"][0];
    let checkpoint = AccessManifestCheckpoint {
        object_kind: "container".to_owned(),
        organization_id: ORG.to_owned(),
        object_id: ROOT.to_owned(),
        epoch: 1,
        manifest_hash: root["manifestHash"].as_str().unwrap().to_owned(),
        updated_at: "2026-04-01T00:00:00Z".to_owned(),
    };
    let _ = advance_access_manifest_checkpoint(&mut device.db, &checkpoint).unwrap();
    device.judge().unwrap();
}

/// Eve signed the newest state, as any admin may. That does not make her the founder.
#[test]
fn only_the_first_state_of_a_policy_names_the_founder() {
    let signed_by = |version: u64, user: &str| json!({ "version": version, "signerUserId": user });
    for first in [None, Some("carol"), Some("eve")] {
        let mut device = Device::new("rule-first-state");
        let previous: Vec<Value> = first
            .into_iter()
            .map(|user| json!({ "state": signed_by(1, user) }))
            .collect();
        let bundle = PrincipalPolicyBundle {
            principal_type: "organization".to_owned(),
            principal_id: ORG.to_owned(),
            state_hash: "state-2".to_owned(),
            is_current: true,
            identity_bundle_format: 1,
            current_state_json: signed_by(2, "eve").to_string(),
            current_payload_json: "{}".to_owned(),
            current_projection_json: "{}".to_owned(),
            current_grants_json: "[]".to_owned(),
            current_member_envelopes_json: "[]".to_owned(),
            previous_states_json: Value::Array(previous).to_string(),
            updated_at: "2026-04-01T00:00:00Z".to_owned(),
        };
        let db = &mut device.db;
        assert!(save_current_principal_policy_bundle(db, &bundle, 2, None, None, &[]).unwrap());
        let judged = device.judge();
        match first {
            // Nothing here says who founded it, so it has to be read.
            None => assert!(
                matches!(&judged, Err(SyncError::RecipientBehind(Recipient::Folder(id))) if id == ROOT),
                "{judged:?}"
            ),
            Some("eve") => judged.unwrap(),
            Some(_) => assert_refused("carol", judged, KeyingVerificationCode::SignerMismatch),
        }
    }
}
