#![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]

//! Security tests for incremental warm-sync bundle verification over a
//! Merkle-verified local format-v2 prefix (`verify_principal_policy_bundle_with_resume`).

use serde_json::Value;
use tearleads_client::repos::checkpoints::{PrincipalPolicyPin, get_principal_policy_checkpoint};
use tearleads_client::repos::principal_history::get_principal_history_prefix;
use tearleads_core::keying::base64::{decode_canonical_base64, encode_canonical_base64};
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};

use crate::admin::policy_history::principal_history_scope_id;
use crate::admin::tests::admin_roster_vouching_fixtures::ORG_ID;

use crate::sync::SyncError;
use crate::sync::steps::policy::step_policy_warmup_pages_tests::{LongOrganization, cursors};

fn flip_signature_byte(raw_b64: &str) -> String {
    let mut bytes = decode_canonical_base64(raw_b64).expect("valid base64 signature");
    bytes[0] ^= 0xFF;
    encode_canonical_base64(&bytes)
}

#[test]
fn warm_sync_incremental_delta_refuses_forged_signature_and_keeps_checkpoint() {
    let mut organization = LongOrganization::new(70);
    assert_eq!(organization.read_after_a_restart(), [0, 32, 64]);
    assert_eq!(organization.stored_versions(), Some(70));

    let scope = principal_history_scope_id("organization", ORG_ID);
    let prefix70 = get_principal_history_prefix(&mut organization.world.install.db, &scope)
        .unwrap()
        .expect("v70 warmup must persist format-v2 prefix");
    assert_eq!(prefix70.version, 70);

    // Advance the server to v73, then corrupt the ML-DSA-87 signature on v72
    // (preserving stateHash, prevStateHash, and roots so ONLY signature verification catches it).
    organization.grow_to(73);
    // `later[0]` is v3, so `later[69]` is v72 (within the K+1..=N delta: v71..=v73).
    let v72_sig = organization.later[69].request_json["state"]["signature"]
        .as_str()
        .unwrap()
        .to_owned();
    organization.later[69].request_json["state"]["signature"] =
        Value::String(flip_signature_byte(&v72_sig));

    {
        let install = &mut organization.world.install;
        let first = install.directory.clone();
        let mut forged_states = vec![&*first, &*organization.world.directory];
        forged_states.extend(&organization.later);
        assert_eq!(forged_states.len(), 73);
        install.serve_directory(&forged_states);
        install.server.requests.clear();
        install.restart();
        let err = install.read_folder_while(|_, _| ()).unwrap_err();
        assert!(
            matches!(
                err,
                SyncError::Keying(ref r)
                    if r.kind == KeyingRefusalKind::Verification(KeyingVerificationCode::SignatureMismatch)
            ),
            "expected SignatureMismatch refusal on forged delta v72, got {err:?}"
        );
        // Confirm the incremental resume path actually ran (resumed from stored v70).
        assert_eq!(cursors(install, "organization", ORG_ID), [0, 70]);
    }

    // Checkpoint, stored bundle, and prefix must all remain at v70.
    let cp =
        get_principal_policy_checkpoint(&mut organization.world.install.db, "organization", ORG_ID)
            .unwrap()
            .unwrap();
    assert!(
        matches!(cp.pin, PrincipalPolicyPin::Pinned { version: 70, .. }),
        "checkpoint must remain pinned at 70, got {:?}",
        cp.pin
    );
    assert_eq!(organization.stored_versions(), Some(70));
    let prefix_after = get_principal_history_prefix(&mut organization.world.install.db, &scope)
        .unwrap()
        .unwrap();
    assert_eq!(prefix_after.version, 70);
}
