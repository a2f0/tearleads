//! A signature has to be checked, and the server denies that whoever made it exists.
#![allow(clippy::unwrap_used, clippy::panic)]

use serde_json::{Value, json};
use tearleads_core::canonical::{StringSet, device_signer_name};
use tearleads_core::keying::{KeyingRefusalKind, KeyingVerificationCode};
use tearleads_sqlite::NativeSqliteConnection;

use super::policy_history_signers::SignerWarmup;
use super::policy_history_walk::VerifiedPageSlice;
use crate::sync::held_people_fixtures::has_seen_other_devices;
use crate::sync::verified_read::VerifiedReadProgress;
use crate::sync::{SyncError, WriterKeyMap, warm_missing_projection_device_signers};
use crate::sync_device_chain_tests::{
    DeviceChainFixture, build_device_chain_fixture, pin_fixture_root_identity,
};
use crate::sync_transport_tests::{ScriptedHttp, authed_client, json_resp};
use crate::test_support::{FixedClock, TempTestDir, open_chacha_db};

const ORIGIN: &str = "https://api.tearleads.test";
const NOW: &str = "2026-06-02T00:00:00.000Z";

/// Runs `read` on a device that knows who Dana is. A server that denies her is refused if this
/// device has verified her devices. Otherwise `read` goes on without her.
fn denies_dana(
    name: &str,
    read: impl Fn(&mut NativeSqliteConnection, &DeviceChainFixture, &str) -> Result<(), SyncError>,
) {
    let dana = build_device_chain_fixture();
    let device = "00000000-0000-4000-8000-000000000001";
    let signer = device_signer_name(device, &"a".repeat(64)).unwrap();
    for has_verified in [false, true] {
        let dir = TempTestDir::new(name);
        let mut db = open_chacha_db(&dir, "denied.db", 0x19);
        pin_fixture_root_identity(&mut db, &dana);
        if has_verified {
            has_seen_other_devices(&mut db, dana.user_id);
        }
        let result = read(&mut db, &dana, &signer);
        if !has_verified {
            result.unwrap();
            continue;
        }
        let Err(SyncError::Keying(refusal)) = result else {
            panic!("{result:?}");
        };
        let rollback = KeyingRefusalKind::Verification(KeyingVerificationCode::Rollback);
        assert_eq!(refusal.kind, rollback, "{refusal:?}");
    }
}

#[test]
fn a_denied_signer_of_a_folder_is_refused_if_the_devices_are_known() {
    denies_dana("denied-folder-signer", |db, dana, signer| {
        let folder = json!({ "path": [{ "event": { "event": {
            "signerUserId": dana.user_id,
            "signerDeviceId": signer,
            "signerKeyFingerprint": "b".repeat(64),
        } } }] });
        let mut http = ScriptedHttp::new(vec![json_resp(404, &json!({ "error": "not found" }))]);
        let clock = FixedClock(100_000);
        let mut client = authed_client(&mut http, &clock);
        let (mut signers, mut warmed) = (WriterKeyMap::default(), vec![]);
        let read = warm_missing_projection_device_signers(
            db,
            &mut client,
            &[&folder],
            None,
            &mut signers,
            &mut warmed,
            NOW,
        );
        assert!(signers.is_empty() && warmed.is_empty());
        assert_eq!(http.seen.len(), 1);
        read
    });
}

#[test]
fn a_denied_signer_of_a_policy_is_refused_if_the_devices_are_known() {
    denies_dana("denied-policy-signer", |db, dana, signer| {
        let entry = json!({ "state": {
            "signerUserId": dana.user_id,
            "signerDeviceId": signer,
            "signerUserKeyFingerprint": "b".repeat(64),
        } });
        let page = VerifiedPageSlice {
            entries: vec![entry],
            next_after_version: None,
            current_state: Value::Null,
            current_projection: Value::Null,
            current_grants: Value::Null,
            current_payload: None,
            current_member_envelopes: None,
        };
        let (mut signers, mut held, mut warmed) = (vec![], vec![], StringSet::new());
        let mut warmup = SignerWarmup::begin(
            db,
            ORIGIN,
            "org-1",
            &[],
            page,
            &mut signers,
            &held,
            &warmed,
            None,
        );
        let mut answer = None;
        for asks in [true, false] {
            let read = warmup.step(
                db,
                ORIGIN,
                NOW,
                &mut signers,
                &mut held,
                &mut warmed,
                answer.take(),
            )?;
            assert_eq!(matches!(read, VerifiedReadProgress::Get(_)), asks);
            answer = Some(Err(SyncError::HttpStatus {
                status: 404,
                code: None,
                message: "not found".to_owned(),
                retry_after_ms: None,
                body: None,
            }));
        }
        assert!(signers.is_empty() && held.is_empty());
        Ok(())
    });
}
