//! The folders that a rotation of a personal organization's group rekeys.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

use std::collections::BTreeMap;

use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;

use crate::blobs::PureRustBulkCrypto;
use crate::sync::crypto_kek::derive_container_kek_wrapping_key_pair;
use crate::sync::hex_lower;
use crate::sync::mutations::unwrap_container_kek_path_for_mutation;
use crate::sync_container_stale_projection_helpers::{World, folder_in, opened_with};
use crate::sync_container_test_helpers::{RecordedRequest, SplitMixRng, make_ctx, signer_keys_for};
use crate::test_support::TestRng;

use super::personal_org_rotation_rekey::{RekeyPlanState, plan_rekeys_for_ids};

/// The group may open the root and the folder at the bottom. The one between them
/// has no grant, so the server does not name it.
#[test]
fn a_folder_between_two_granted_ones_gets_a_new_key_too() {
    let mut world = World::new();
    let alice = &world.alice;
    let root = &world.other.writer_projection;
    let between = folder_in(&mut TestRng(61), root, "ctr-between", alice);
    let bottom = folder_in(&mut TestRng(62), &between, "ctr-bottom", alice);
    let keys = alice.caller_keys();
    let old = unwrap_container_kek_path_for_mutation(
        &PureRustBulkCrypto,
        &between,
        &keys,
        &StringMap::new(),
    )
    .unwrap();
    let targets = StringMap::from([("alice".to_owned(), alice.target.clone())]);
    let groups = StringMap::new();
    let signers = signer_keys_for(&[alice]);
    let ctx = make_ctx(alice, &keys, &targets, &groups, &signers);
    let mut state = RekeyPlanState {
        projections_by_id: BTreeMap::from([
            ("ctr-other".to_owned(), root.clone()),
            ("ctr-bottom".to_owned(), bottom),
        ]),
        authored_paths: Vec::new(),
        temp_keks: StringMap::new(),
        heads: Vec::new(),
        requests: Vec::new(),
    };
    let ids = ["ctr-bottom".to_owned(), "ctr-other".to_owned()];
    let rng = &mut SplitMixRng(0x4E);
    let db = &mut world.db;
    plan_rekeys_for_ids(db, &PureRustBulkCrypto, rng, &ctx, &ids, &mut state).unwrap();

    let order: Vec<&str> = state
        .heads
        .iter()
        .map(|h| h.container_id.as_str())
        .collect();
    assert_eq!(order, ["ctr-other", "ctr-between", "ctr-bottom"]);
    let sent: Vec<RecordedRequest> = state
        .requests
        .into_iter()
        .map(|body| RecordedRequest {
            url: String::new(),
            body: Some(body),
        })
        .collect();
    let level = between["containerKeks"].as_array().unwrap().last().unwrap();
    let old = old
        .get(level["containerKeyEpochId"].as_str().unwrap())
        .unwrap();
    let pair = derive_container_kek_wrapping_key_pair("ctr-between", old).unwrap();
    let fingerprint = hex_lower(&sha256_bytes(&pair.public_key));
    assert_eq!(opened_with(&sent, &[(&pair.secret_key, &fingerprint)]), 0);
}
