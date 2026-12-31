//! Live-API regression tests for persistent-store `seed --roster` reruns and
//! moved-folder handling:
//! - Rerunning `seed --roster` on a persistent store refreshes collaborative
//!   documents through the owner's session and performs zero member sign-ins.
//! - `seed --roster` names each member on the roster, once.
//! - Running plain `seed`, moving a seeded folder out of root, and then
//!   running `seed --roster` leaves the moved folder untouched without failing
//!   on member additions.
//!
//! Marked `#[ignore]`; run via `bun run test:rust-live-api`.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::too_many_lines
)]

use std::fs;

use serde_json::json;
use sha2::{Digest, Sha256};
use tearleads_client::ports::ClockPort;
use tearleads_client::repos::documents::get_document_projection;
use tearleads_client::repos::org_read_model::{
    load_org_directory_users, load_org_profile_document_ids,
};
use tearleads_core::canonical::device_signer_name;
use tearleads_engine::auth::device_enrollment::{
    DeviceEnrollmentOutcome, RootKeyMaterial, decode_enrollment_keys, enroll_user_device,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::seed::deterministic::{derive_stable_document_id, seed_folder_id};
use tearleads_engine::sync::hex_lower;
use tearleads_engine::sync::mutations::{
    ContainerMutationAuthor, ContainerMutationContext, create_container, move_container,
};
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::{NativeClock, NativeRng};
use tearleads_host::identity_store::RecoveryKeyStore;
use tearleads_host::keychain::MemoryKeychain;
use tearleads_host::targets::TargetName;

use crate::cli_live_keepass_auth_tests::{LiveOriginHttpFactory, TempDir, unique_phrase};
use crate::io_ctx::{CliEnv, derive_identity_from_phrase, with_authenticated_session};
use crate::runner::run_cli;
use crate::sync_transfer::{ResolvePersonalAccountParams, resolve_personal_account};
use crate::test_support::{MockIo, argv};
use crate::trace::Tracer;

fn write_collab_seed_dataset(dir: &std::path::Path, seed_phrase: &str) {
    fs::create_dir_all(dir.join("tearleads")).expect("mkdir tearleads");
    let seed = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": seed_phrase,
        "contacts": [{"id": "bob-builder", "fields": {"firstName": "Bob", "lastName": "Builder"}}],
        "files": [],
        "groups": [{"name": "Family", "members": ["bob-builder"]}],
        "folders": [{
            "name": "Family",
            "grants": [{"group": "Family", "access": "write"}],
            "notes": [{
                "text": "Shared family plan\n- Owner line",
                "additions": [{"author": "bob-builder", "text": "- Bob persistent line"}]
            }],
            "files": []
        }],
        "notes": [{"text": "Root Note\nPersistent seed test."}]
    });
    let seed_bytes = serde_json::to_vec_pretty(&seed).expect("serialize seed.json");
    let exp_bytes = b"{}\n";
    fs::write(dir.join("tearleads/seed.json"), &seed_bytes).expect("write seed.json");
    fs::write(dir.join("tearleads/expectations.json"), exp_bytes).expect("write expectations.json");
    let manifest = json!({
        "asOf": "2026-10-01",
        "files": [
            {"bytes": exp_bytes.len(), "path": "tearleads/expectations.json", "sha256": hex_lower(&Sha256::digest(exp_bytes))},
            {"bytes": seed_bytes.len(), "path": "tearleads/seed.json", "sha256": hex_lower(&Sha256::digest(&seed_bytes))}
        ]
    });
    fs::write(
        dir.join("manifest.json"),
        serde_json::to_vec_pretty(&manifest).expect("serialize manifest.json"),
    )
    .expect("write manifest.json");
}

/// The name each roster member's bound profile gives them, from the store's last
/// read of the API's roster. A member with no profile bound has no name.
fn roster_member_names(data_dir: &std::path::Path, seed_phrase: &str) -> Vec<Option<String>> {
    let derived = derive_identity_from_phrase(seed_phrase).expect("derive owner");
    let mut store = NativeAccountStore::open_persistent(
        data_dir,
        TargetName::Production,
        &derived.signing_fingerprint,
        &derived.keys.signing_secret_key,
        i64::try_from(NativeClock.now_ms()).unwrap_or(i64::MAX),
    )
    .expect("open persistent store");
    let db = store.db_mut();
    let organizations = load_org_profile_document_ids(db).expect("load organizations");
    let (organization_id, _) = organizations.iter().next().expect("personal org");
    let users = load_org_directory_users(db, organization_id).expect("load roster");
    let names = users
        .iter()
        .filter(|user| !user.is_personal_organization_owner)
        .map(|user| {
            let local_id = format!("org-profile:{organization_id}:{}", user.user_id);
            let profile_id = user.profile_document_id.as_deref()?;
            assert_eq!(profile_id, derive_stable_document_id(&local_id));
            let profile = get_document_projection(db, &local_id).expect("load roster profile");
            Some(profile.expect("roster profile is stored").title)
        })
        .collect();
    store.close_now();
    names
}

#[test]
#[ignore = "requires live @tearleads/api server; run via `bun run test:rust-live-api`"]
fn live_api_cli_persistent_seed_roster_rerun_zero_member_signins_and_moved_folder_skip() {
    let origin = std::env::var("TEARLEADS_LIVE_API_ORIGIN")
        .expect("TEARLEADS_LIVE_API_ORIGIN must be set; run via `bun run test:rust-live-api`");
    let tmp = TempDir::new("seed-persist");
    let data_dir = tmp.0.join("data");
    fs::create_dir_all(&data_dir).expect("mkdir data");
    let mut env = CliEnv {
        key_store: RecoveryKeyStore::new(MemoryKeychain::new()),
        http_factory: LiveOriginHttpFactory(origin.clone()),
        data_dir: Some(data_dir),
        clock: NativeClock,
        rng: NativeRng,
        trace_by_default: false,
    };

    // 1. Persistent-store `seed --roster` rerun must refresh collaborative docs via owner
    //    and perform ZERO member sign-ins on the second run.
    let phrase1 = unique_phrase(0xC3);
    let ds1 = tmp.0.join("ds1");
    write_collab_seed_dataset(&ds1, &phrase1);
    let ds1_s = ds1.to_string_lossy().into_owned();
    let mut reg1 = MockIo::with_secret(&phrase1);
    run_cli(
        &argv(&["register", "--label", "persist", "--accept-terms"]),
        &mut env,
        &mut reg1,
    )
    .expect("register persist");

    let mut run1 = MockIo::new();
    run_cli(
        &argv(&[
            "seed",
            "--roster",
            "--accept-terms",
            "--dataset-dir",
            &ds1_s,
            "--trace",
        ]),
        &mut env,
        &mut run1,
    )
    .expect("seed --roster run 1");
    let count_sign_ins = |io: &MockIo| {
        io.stderr
            .iter()
            .filter(|l| l.contains("phase sign in:"))
            .count()
    };
    assert!(run1.stdout_str().contains("1 new member line"));
    assert_eq!(
        count_sign_ins(&run1),
        3,
        "expected 3 sign-ins on first run (owner + roster + member addition):\n{}",
        run1.stderr.join("\n")
    );

    let mut run2 = MockIo::new();
    run_cli(
        &argv(&[
            "seed",
            "--roster",
            "--accept-terms",
            "--dataset-dir",
            &ds1_s,
            "--trace",
        ]),
        &mut env,
        &mut run2,
    )
    .expect("seed --roster run 2");
    assert!(run2.stdout_str().contains("0 new member lines"));
    assert_eq!(
        count_sign_ins(&run2),
        2,
        "expected 0 member-addition sign-ins on persistent rerun (2 total: owner + roster lookup):\n{}",
        run2.stderr.join("\n")
    );
    // The rerun read the roster back from the API before it seeded anything.
    assert_eq!(
        roster_member_names(env.data_dir.as_deref().expect("data dir"), &phrase1),
        [Some("Bob Builder".to_owned())]
    );
    let profiles_seeded = |io: &MockIo| {
        io.stderr
            .iter()
            .filter(|l| l.contains("seed roster profile:"))
            .count()
    };
    assert_eq!((profiles_seeded(&run1), profiles_seeded(&run2)), (1, 0));

    // 2. Plain `seed` -> move seeded `Family` folder into `Archive` -> `seed --roster`
    //    must leave the moved folder alone without failing on member additions.
    let phrase2 = unique_phrase(0xD4);
    let ds2 = tmp.0.join("ds2");
    write_collab_seed_dataset(&ds2, &phrase2);
    let ds2_s = ds2.to_string_lossy().into_owned();
    let mut reg2 = MockIo::with_secret(&phrase2);
    run_cli(
        &argv(&["register", "--label", "moved", "--accept-terms"]),
        &mut env,
        &mut reg2,
    )
    .expect("register moved");
    let mut plain_io = MockIo::new();
    run_cli(
        &argv(&["seed", "--dataset-dir", &ds2_s]),
        &mut env,
        &mut plain_io,
    )
    .expect("plain seed");
    let sec_dir = tmp.0.join("archive-src");
    fs::create_dir_all(&sec_dir).expect("mkdir archive-src");
    fs::write(sec_dir.join("a.env"), "K=V\n").expect("write a.env");
    let sec_s = sec_dir.to_string_lossy().into_owned();
    let mut arch_io = MockIo::new();
    run_cli(
        &argv(&["restore-matrix-secrets", &sec_s, "--name", "Archive"]),
        &mut env,
        &mut arch_io,
    )
    .expect("create Archive folder");

    let derived2 = derive_identity_from_phrase(&phrase2).expect("derive moved");
    let now_ms = i64::try_from(env.clock.now_ms()).unwrap_or(i64::MAX);
    let now_iso = env.clock.now_iso();
    let mut mv_store = NativeAccountStore::open_ephemeral(
        TargetName::Production,
        &derived2.signing_fingerprint,
        now_ms,
    )
    .expect("open ephemeral store");
    let mut mv_io = MockIo::new();
    let tracer = Tracer::disabled();
    with_authenticated_session(
        &mut env,
        origin.trim_end_matches('/'),
        &derived2,
        None,
        &tracer,
        &mut mv_io,
        |client, auth, rng| {
            let mut acct = resolve_personal_account(
                &mut mv_store,
                client,
                rng,
                ResolvePersonalAccountParams::new(auth, &derived2, None, "move-test", &now_iso),
                &tracer,
            )?;
            let family_id =
                seed_folder_id(&derived2.keys.signing_secret_key, &acct.root_id, "Family")?;
            let archive_id = acct
                .containers
                .iter()
                .find(|c| c.display_name.as_deref() == Some("Archive"))
                .map(|c| c.id.clone())
                .expect("find Archive container");
            let src_proj = acct
                .container_projections
                .get(&family_id)
                .expect("Family proj")
                .clone();
            let dst_proj = acct
                .container_projections
                .get(&archive_id)
                .expect("Archive proj")
                .clone();
            let mut known_keks = acct.sync.executor.known_container_keks().clone();
            let mut held_citations = std::mem::take(&mut acct.sync.held_citations);
            let ctx = acct.sync.executor.mutation_context(&now_iso);
            let mut lane = tearleads_engine::sync::mutations::SyncLanePorts::new(
                mv_store.db_mut(),
                client,
                &PureRustBulkCrypto,
                rng,
                &mut held_citations,
            );
            let res = move_container(
                &mut lane,
                tearleads_engine::sync::mutations::ContainerProjectionWire::from_wire(&src_proj),
                tearleads_engine::sync::mutations::ContainerProjectionWire::from_wire(&dst_proj),
                false,
                &ctx,
                &mut known_keks,
            );
            acct.sync.held_citations = held_citations;
            let _ = res?;
            Ok(())
        },
    )
    .expect("move Family into Archive");
    mv_store.close_now();

    let mut roster_after_move = MockIo::new();
    run_cli(
        &argv(&[
            "seed",
            "--roster",
            "--accept-terms",
            "--dataset-dir",
            &ds2_s,
        ]),
        &mut env,
        &mut roster_after_move,
    )
    .expect("seed --roster after moving folder must succeed");
    assert!(
        roster_after_move
            .stdout_str()
            .contains("Left 1 seeded folder you moved out of the root unchanged."),
        "expected moved-folder message, got:\n{}",
        roster_after_move.stdout_str()
    );

    // 3. Enroll a real device and create a child container signed with canonical
    //    `device:<deviceId>:<stateHash>` (matching web/desktop/mobile app writes).
    //    `tearleads ls` and `tearleads seed --roster` must verify it cleanly.
    let mut dev_store = NativeAccountStore::open_ephemeral(
        TargetName::Production,
        &derived2.signing_fingerprint,
        now_ms,
    )
    .expect("open ephemeral device store");
    let mut dev_io = MockIo::new();
    let device_folder_id: String = with_authenticated_session(
        &mut env,
        origin.trim_end_matches('/'),
        &derived2,
        None,
        &tracer,
        &mut dev_io,
        |client, auth, rng| {
            let root_keys = RootKeyMaterial {
                signing_public_key: derived2.keys.signing_public_key.clone(),
                signing_secret_key: derived2.keys.signing_secret_key.clone(),
                recovery_public_key: derived2.keys.encapsulation_public_key.clone(),
                recovery_secret_key: derived2.keys.encapsulation_secret_key.clone(),
            };
            let DeviceEnrollmentOutcome::Enrolled {
                enrollment,
                chain_state_hash,
                ..
            } = enroll_user_device(
                dev_store.db_mut(),
                client,
                &PureRustBulkCrypto,
                rng,
                &tearleads_engine::auth::device_enrollment::EnrollUserDeviceInput {
                    user_id: &auth.session.user_id,
                    root_keys: &root_keys,
                    label: Some("App Device"),
                    descriptor: None,
                    now_iso: &now_iso,
                },
            )?
            else {
                panic!("expected enrolled device");
            };
            let dev_keys = decode_enrollment_keys(&enrollment)?;
            let mut acct = resolve_personal_account(
                &mut dev_store,
                client,
                rng,
                ResolvePersonalAccountParams::new(
                    auth,
                    &derived2,
                    None,
                    "device-folder-test",
                    &now_iso,
                ),
                &tracer,
            )?;
            let root_proj = acct
                .container_projections
                .get(&acct.root_id)
                .expect("root proj")
                .clone();
            let device_author = ContainerMutationAuthor {
                organization_id: acct.author.organization_id.clone(),
                signer_user_id: auth.session.user_id.clone(),
                signer_device_id: device_signer_name(&dev_keys.device_id, &chain_state_hash)
                    .expect("canonical device signer name"),
                signer_public_key: dev_keys.signing_public_key,
                signer_secret_key: dev_keys.signing_secret_key,
            };
            let mut known_keks = acct.sync.executor.known_container_keks().clone();
            let mut held_citations = std::mem::take(&mut acct.sync.held_citations);
            let ctx = ContainerMutationContext {
                author: &device_author,
                caller_keys: acct.sync.executor.caller_keys(),
                user_targets: acct.sync.executor.user_targets(),
                user_chain_histories: Some(acct.sync.executor.trusted_chain_histories()),
                group_policies: acct.sync.executor.group_policies(),
                unread_groups: None,
                signer_public_keys: acct.sync.executor.signer_public_keys(),
                signed_access_sink: None,
                now_iso: &now_iso,
            };
            let mut lane = tearleads_engine::sync::mutations::SyncLanePorts::new(
                dev_store.db_mut(),
                client,
                &PureRustBulkCrypto,
                rng,
                &mut held_citations,
            );
            let created = create_container(
                &mut lane,
                root_proj,
                &tearleads_engine::sync::mutations::CreateContainerSpec::default(),
                &ctx,
                &mut known_keks,
            );
            acct.sync.held_citations = held_citations;
            let created = created?;
            Ok(created.ack.container.container_id)
        },
    )
    .expect("create enrolled-device-signed container");
    dev_store.close_now();

    let mut ls_after_dev = MockIo::new();
    run_cli(&argv(&["ls"]), &mut env, &mut ls_after_dev)
        .expect("ls must verify enrolled-device-signed container");
    assert!(
        ls_after_dev.stdout_str().contains(&device_folder_id),
        "expected device folder {device_folder_id} in ls output:\n{}",
        ls_after_dev.stdout_str()
    );

    let mut seed_after_dev = MockIo::new();
    run_cli(
        &argv(&[
            "seed",
            "--roster",
            "--accept-terms",
            "--dataset-dir",
            &ds2_s,
        ]),
        &mut env,
        &mut seed_after_dev,
    )
    .expect("seed --roster must verify enrolled-device-signed container");
}
