//! Offline unit tests for per-state principal-policy signer resolution &
//! monotonicity (`executor_principal_signers`), `contentKeyBundles` fallback in
//! historical document write authorizations (`executor_authz`), and durable
//! detach sighting persistence (`executor_attach_detach`).

#![allow(clippy::unwrap_used, clippy::expect_used)]

use serde_json::json;
use tearleads_client::repos::document_runtime::restore_attachment_slots;
use tearleads_client::repos::documents::upsert_document;
use tearleads_client::subsystems::documents::RemovedSlotSightingWrite;
use tearleads_core::canonical::device_signer_name;
use tearleads_core::keying::device::progress::{AddedDevice, ChainAdvance, ChainDevice};

use crate::sync::hex_lower;
use crate::sync::runner::executor::DefaultSyncLaneExecutor;
use crate::sync::runner::executor_attach_detach::persist_detach_sighting_writes;
use crate::sync::runner::executor_principal_signers::resolve_policy_signers_for_bundle;
use crate::sync::runner::fixtures::{
    HistoricalDocument, added_device, chain_device, migrated_storage, note_executor, note_record,
    signing_key, synced_chain,
};

struct PolicyChainFixture {
    exec: DefaultSyncLaneExecutor,
    d1_fp: String,
    d2_fp: String,
    d1_at_h1: String,
    d1_at_h3: String,
    d2_at_h1: String,
    d2_at_h2: String,
    d2_at_h3: String,
}

fn make_policy_chain_fixture() -> PolicyChainFixture {
    let (root_pub, root_fp) = signing_key(30);
    let (first_pub, d1_fp) = signing_key(31);
    let (second_pub, d2_fp) = signing_key(32);
    let d1_id = "11111111-1111-4111-8111-111111111111";
    let d2_id = "22222222-2222-4222-8222-222222222222";
    let (h1_b, h2_b, h3_b) = ([0x11_u8; 32], [0x22_u8; 32], [0x33_u8; 32]);
    let (h1, h2, h3) = (hex_lower(&h1_b), hex_lower(&h2_b), hex_lower(&h3_b));

    let second_at = "2026-04-07T00:01:00.000Z".to_owned();
    let mut synced = synced_chain(
        &root_fp,
        3,
        &h3,
        vec![
            chain_device(d1_id, &first_pub, "c", false),
            ChainDevice {
                added_at: second_at.clone(),
                ..chain_device(d2_id, &second_pub, "d", true)
            },
        ],
        ChainAdvance {
            head: None,
            state_hashes: vec![h1_b, h2_b, h3_b],
            removals: Vec::new(),
            added_devices: vec![
                AddedDevice {
                    removed_version: Some(3.0),
                    ..added_device(d1_id, &first_pub, "c", 1.0)
                },
                AddedDevice {
                    added_at: second_at,
                    ..added_device(d2_id, &second_pub, "d", 2.0)
                },
            ],
            opened_key_epochs: Vec::new(),
        },
    );
    synced.chain.head_key_epoch = 2.0;
    let mut exec = note_executor(1, 99);
    exec.register_synced_user_chain(&root_pub, &synced).unwrap();
    PolicyChainFixture {
        exec,
        d1_fp,
        d2_fp,
        d1_at_h1: device_signer_name(d1_id, &h1).unwrap(),
        d1_at_h3: device_signer_name(d1_id, &h3).unwrap(),
        d2_at_h1: device_signer_name(d2_id, &h1).unwrap(),
        d2_at_h2: device_signer_name(d2_id, &h2).unwrap(),
        d2_at_h3: device_signer_name(d2_id, &h3).unwrap(),
    }
}

fn state_json(ver: u64, device: &str, fp: &str) -> serde_json::Value {
    json!({
        "version": ver,
        "signerUserId": "alice",
        "signerDeviceId": device,
        "signerUserKeyFingerprint": fp,
    })
}

#[test]
fn policy_signer_resolver_enforces_chain_activity_and_monotonicity() {
    let f = make_policy_chain_fixture();
    let signers = f.exec.signer_public_keys();
    let histories = f.exec.trusted_chain_histories();

    // Valid: v1 signed by d1@h1 before removal, v2 signed by active d2@h2.
    let valid_bundle = json!({
        "previousStates": [{ "state": state_json(1, &f.d1_at_h1, &f.d1_fp) }],
        "currentState": state_json(2, &f.d2_at_h2, &f.d2_fp),
    });
    let resolve = |b: &serde_json::Value| {
        resolve_policy_signers_for_bundle(
            crate::sync::trust::parse::principal_policy_parse::PolicyBundleWire::from_wire(b),
            signers,
            histories,
        )
    };
    let resolved = resolve(&valid_bundle).unwrap();
    assert_eq!(resolved.len(), 2);
    let assert_refused = |case: &str, bundle: &serde_json::Value, reason: &str| {
        let refusal = resolve(bundle).unwrap_err().to_string();
        assert!(refusal.contains(reason), "{case}: {refusal}");
    };

    assert_refused(
        "removed d1 signs under post-removal head h3",
        &json!({
            "previousStates": [],
            "currentState": state_json(1, &f.d1_at_h3, &f.d1_fp),
        }),
        "not active at cited chain state",
    );

    // v1 already proved chain v3 (where d1 was removed), so v2 cannot be signed by
    // removed d1 citing pre-removal h1.
    assert_refused(
        "removed d1 signs after a state that proves its removal",
        &json!({
            "previousStates": [{ "state": state_json(1, &f.d2_at_h3, &f.d2_fp) }],
            "currentState": state_json(2, &f.d1_at_h1, &f.d1_fp),
        }),
        "already removed in an earlier policy state",
    );

    assert_refused(
        "d2 cites h1, from before its enrollment",
        &json!({
            "previousStates": [],
            "currentState": state_json(1, &f.d2_at_h1, &f.d2_fp),
        }),
        "not active at cited chain state",
    );

    assert_refused(
        "a device key signs under the root's name",
        &json!({
            "previousStates": [],
            "currentState": state_json(1, "root", &f.d2_fp),
        }),
        "disagrees with root key",
    );
}

#[test]
fn historical_authorization_builder_refills_targets_from_content_key_bundles() {
    let document = HistoricalDocument::new();
    let bundle = json!({
        "contentKeyEpoch": 1,
        "linkSetManifestHash": document.first_manifest_hash,
        "targetHash": document.target_hash,
        "targets": [document.target],
    });
    let allowed = document.authorize(&document.target_hash, None, &[bundle]);
    document.assert_allows_history(&allowed.unwrap());
}

#[test]
fn detach_sighting_writes_persist_and_restore_across_restart() {
    let mut storage = migrated_storage();
    let _ = upsert_document(&mut storage, &note_record("loc-att", "doc-att", None)).unwrap();
    let mut slots_after = |writes: &[(&str, RemovedSlotSightingWrite)], now_iso: &str| {
        let writes: Vec<_> = writes
            .iter()
            .map(|(slot, write)| ((*slot).to_owned(), *write))
            .collect();
        persist_detach_sighting_writes(
            &mut storage,
            "note",
            "loc-att",
            "doc-att",
            &writes,
            now_iso,
        )
        .unwrap();
        restore_attachment_slots(&mut storage, "note", "loc-att", "doc-att").unwrap()
    };

    assert_eq!(
        slots_after(
            &[
                ("slot-a", RemovedSlotSightingWrite::Record),
                ("slot-b", RemovedSlotSightingWrite::Record),
                ("slot-c", RemovedSlotSightingWrite::Keep),
            ],
            "2026-04-07T00:01:00.000Z",
        ),
        ["slot-a", "slot-b"]
    );

    assert_eq!(
        slots_after(
            &[
                ("slot-a", RemovedSlotSightingWrite::Forget),
                ("slot-b", RemovedSlotSightingWrite::Keep),
            ],
            "2026-04-07T00:02:00.000Z",
        ),
        ["slot-b"]
    );
}
