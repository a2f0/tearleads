//! A backup is a file that anybody can have written. What it says of the user's own
//! root folder must not decide who can read the next note.

#![allow(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::indexing_slicing,
    clippy::cast_precision_loss
)]

use serde_json::{Value, json};
use tearleads_client::backup::table::{BackupIndex, BackupRow, BackupSqlValue, BackupTable};
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort as _};
use tearleads_client::repos::containers::{
    PersonalRootProof, quarantine_containers_discovery, record_superseded_container_binding,
    upsert_container, upsert_personal_root_proof, upsert_verified_session_root,
};
use tearleads_client::repos::identity_pins::IdentityPinProvenance;
use tearleads_client::schema::all_tables;
use tearleads_core::canonical::StringMap;
use tearleads_engine::backup::database::{read_backup_database, restore_backup_database};
use tearleads_engine::sync::crypto_dek::unwrap_document_dek_from_targets;
use tearleads_engine::sync::session_root::verify_personal_root_proof;
use zeroize::Zeroizing;

use crate::WasmEngineState;
use crate::host_bridge::{EngineHostCallbacks as _, HostRng, HostStoragePort};
use crate::test_host::NativeCallbackHost;
use crate::tests_child_projection_fixtures::{
    ROOT_CONTAINER_KEK, build_container_fixture, build_container_fixture_impl, projection_batch,
};
use crate::tests_live_sync::{
    ORG_ID, RUNTIME_SEED, USER_ID, setup_authed_engine, start_authed_engine,
};
use crate::tests_live_sync_fixtures::{
    ContainerFixture, LiveActor, call_ok, deliver_http_json, find_http_effect,
};
use crate::tests_mutations::ROOT_ID;
use crate::tests_session_root::{
    ask_root, name_root, pin_identity, remote_root_row, replay_answer, replay_step, root_batch,
    root_incidents, selected_root, verified_root,
};

#[path = "tests_restored_checkpoints.rs"]
mod checkpoints;
#[path = "tests_restored_backup_proofs.rs"]
mod proofs;
#[path = "tests_restore_while_syncing.rs"]
mod while_syncing;

const NOW: &str = "2026-04-07T00:01:00.000Z";
/// A folder below the user's root that the user has shared with Bob.
const SHARED: &str = "40000000-0000-4000-8000-0000000000d1";
/// Its key, which Bob has too.
const SHARED_KEK: [u8; 32] = [0x6E; 32];
const BOB: &str = "user-bob";
/// Another organization, and its root folder.
const CLUB: &str = "org-club";
const CLUB_ROOT: &str = "40000000-0000-4000-8000-0000000000d2";
/// Bob's personal organization: its id is derived from his root folder.
const BOBS_ORG: &str = "6635a975-949f-485d-8c43-1a67d9a77369";
const BOBS_ROOT: &str = "40000000-0000-4000-8000-0000000000d2";

/// A backup, and what else somebody has put into the file.
pub(crate) struct BackupFile {
    tables: Vec<BackupTable>,
    indexes: Vec<BackupIndex>,
}

impl BackupFile {
    pub(crate) fn of(host: &NativeCallbackHost) -> Self {
        let exported = read_backup_database(&mut HostStoragePort::new(host)).unwrap();
        Self {
            tables: exported.tables,
            indexes: exported.indexes,
        }
    }

    /// The file has `name` too, as `host` has it. Earlier versions exported it.
    pub(crate) fn with(mut self, host: &NativeCallbackHost, name: &str) -> Self {
        let rows = HostStoragePort::new(host).exec(&SqlQuery {
            sql: format!("SELECT * FROM \"{name}\""),
            bindings: Vec::new(),
        });
        let rows: Vec<BackupRow> = rows.unwrap().rows.iter().map(backup_row).collect();
        assert!(!rows.is_empty(), "{name}");
        let table = all_tables().into_iter().find(|it| it.name == name);
        self.tables.retain(|it| it.name != name);
        self.tables.push(BackupTable {
            name: name.to_owned(),
            sql: table.unwrap().create_sql.to_owned(),
            columns: rows[0]
                .fields
                .iter()
                .map(|(name, _)| name.clone())
                .collect(),
            rows,
        });
        self
    }

    /// The file has nothing of `folder`.
    fn without_folder(mut self, folder: &str) -> Self {
        let id = Some(&BackupSqlValue::String(folder.to_owned()));
        let containers = self.tables.iter_mut().find(|it| it.name == "containers");
        let rows = &mut containers.unwrap().rows;
        let before = rows.len();
        rows.retain(|row| row.get("id") != id);
        assert_eq!(rows.len() + 1, before);
        self
    }

    pub(crate) fn restore_onto(&self, host: &NativeCallbackHost) {
        let now_ms = host.now_ms();
        let storage = &mut HostStoragePort::new(host);
        let (tables, indexes) = (&self.tables, &self.indexes);
        let restored = restore_backup_database(storage, tables, indexes, &[], "peer", now_ms, NOW);
        let _ = restored.unwrap();
    }
}

fn backup_row(row: &tearleads_client::ports::SqlRow) -> BackupRow {
    let field = |(name, value): (&String, &SqlValue)| {
        let value = match value {
            SqlValue::Null => BackupSqlValue::Null,
            SqlValue::Text(text) => BackupSqlValue::String(text.clone()),
            SqlValue::Integer(number) => BackupSqlValue::Number(*number as f64),
            other => panic!("{name}: {other:?}"),
        };
        (name.clone(), value)
    };
    BackupRow {
        fields: row.columns.iter().map(field).collect(),
    }
}

/// The user's device with both folders, on which `root` counts as the user's own.
fn device_with_root(root: Option<&str>) -> (NativeCallbackHost, WasmEngineState, LiveActor) {
    let (host, state, actor) = setup_authed_engine(true);
    pin_identity(&host, &actor, IdentityPinProvenance::SelfPin);
    let storage = &mut HostStoragePort::new(&host);
    let mut shared = remote_root_row(SHARED, ORG_ID);
    shared.parent_id = Some(ROOT_ID.to_owned());
    for folder in [remote_root_row(ROOT_ID, ORG_ID), shared] {
        upsert_container(storage, &folder).unwrap();
    }
    if let Some(root) = root {
        upsert_verified_session_root(storage, &verified_root(ORG_ID, root, USER_ID)).unwrap();
    }
    (host, state, actor)
}

/// The device holds the root folder of an organization, which `founder` has signed.
fn hold_root(host: &NativeCallbackHost, organization: &str, root: &str, founder: &str) {
    let storage = &mut HostStoragePort::new(host);
    upsert_container(storage, &remote_root_row(root, organization)).unwrap();
    upsert_verified_session_root(storage, &verified_root(organization, root, founder)).unwrap();
}

/// The device holds the root folder of the club that the user has founded.
fn hold_club(host: &NativeCallbackHost) {
    hold_root(host, CLUB, CLUB_ROOT, USER_ID);
}

/// Where a note goes that the user writes before the next sign-in.
fn root_without_a_session(host: &NativeCallbackHost) -> Option<String> {
    ask_root(host, "", None).local_root_container_id
}

/// The sign-in names the user's root, and the server sends what the user signed.
fn sign_in(host: &NativeCallbackHost, actor: &LiveActor) {
    let mut state = start_authed_engine(host, actor, true);
    name_root(&mut state, ROOT_ID);
    let to_check = Some((ROOT_ID.to_owned(), true));
    assert_eq!(selected_root(host, &state), to_check);
    let batch = root_batch(host, ORG_ID, ROOT_ID, actor);
    let _ = replay_answer(host, &mut state, 200, &batch);
}

/// A backup of the user that names the shared folder as the user's own root.
fn prepared_file() -> BackupFile {
    let (host, _, _) = device_with_root(Some(SHARED));
    BackupFile::of(&host).with(&host, "verified_session_roots")
}

/// The root and the shared folder, as the user has signed them.
fn folders(host: &NativeCallbackHost, actor: &LiveActor) -> [ContainerFixture; 2] {
    let bob = LiveActor::new(78, ORG_ID, BOB, "device-bob");
    let rng = &mut HostRng::new(host);
    let root = build_container_fixture(rng, ORG_ID, ROOT_ID, actor);
    let parent = Some((ROOT_ID, &root));
    let shared = build_container_fixture_impl(rng, ORG_ID, SHARED, parent, None, actor, Some(&bob));
    [root, shared]
}

/// Writes a note where the page puts new notes, and returns what the app sends for it.
fn send_new_note(
    host: &NativeCallbackHost,
    state: &mut WasmEngineState,
    [root, shared]: &[ContainerFixture; 2],
) -> Value {
    let place = ask_root(host, ORG_ID, Some(USER_ID)).root_container_id;
    let note = json!({
        "localId": "note-1", "containerId": place, "organizationId": ORG_ID,
        "documentKind": "note", "title": "note", "text": "note", "userId": USER_ID,
        "runtimePeerSeed": RUNTIME_SEED,
    });
    let _ = call_ok(host, state, "saveDocument", &note);
    let mut step = replay_step(host, state);
    for _ in 0..6 {
        let (id, _, url, body) = find_http_effect(&step).expect("a request");
        if url.ends_with("/documents") {
            return body;
        }
        assert!(
            url.contains("/containers/writer-projections/query"),
            "{url}"
        );
        let path = if body["containerIds"][0] == json!(SHARED) {
            vec![root, shared]
        } else {
            vec![root]
        };
        step = deliver_http_json(host, state, id, 200, &projection_batch(ORG_ID, &path));
    }
    panic!("the note is not sent");
}

/// Whether somebody with the key of `folder` can read the note that `sent` creates.
fn is_opened_by(sent: &Value, folder: &ContainerFixture, kek: [u8; 32]) -> bool {
    let bundle = &sent["contentKeyBundle"];
    let keys = StringMap::from([(folder.key_epoch_id.clone(), Zeroizing::new(kek))]);
    unwrap_document_dek_from_targets(
        sent["event"]["objectId"].as_str().unwrap(),
        1,
        bundle["signedBundle"]["contentKeyCommitment"]
            .as_str()
            .unwrap(),
        bundle["targets"].as_array(),
        &keys,
    )
    .unwrap()
    .is_some()
}

/// Builds and saves a valid ML-DSA-87 root-key-signed `personal_root_proofs`
/// row for `(organization_id, root_id)` signed by `signer`.
fn store_root_proof(
    host: &NativeCallbackHost,
    organization_id: &str,
    root_id: &str,
    signer: &LiveActor,
) -> PersonalRootProof {
    let fixture =
        build_container_fixture(&mut HostRng::new(host), organization_id, root_id, signer);
    let event = &fixture.bundle["event"]["event"];
    let body = &fixture.bundle["event"]["body"];
    let proof = PersonalRootProof {
        organization_id: organization_id.to_owned(),
        container_id: root_id.to_owned(),
        signer_user_id: signer.author.signer_user_id.clone(),
        signer_key_fingerprint: signer.signer_fp.clone(),
        event_json: serde_json::to_string(event).unwrap(),
        body_json: serde_json::to_string(body).unwrap(),
        updated_at: NOW.to_owned(),
    };
    assert!(verify_personal_root_proof(&proof, &signer.author.signer_public_key).is_some());
    upsert_personal_root_proof(&mut HostStoragePort::new(host), &proof).unwrap();
    proof
}

/// A brand-new migrated database with no identity pins and no session yet.
fn empty_new_device() -> NativeCallbackHost {
    let host = NativeCallbackHost::open_memory().unwrap();
    let _ = call_ok(
        &host,
        &mut WasmEngineState::new(),
        "migrateSchema",
        &json!({}),
    );
    host
}

#[test]
fn a_restored_backup_does_not_choose_who_reads_new_notes() {
    let (host, _, actor) = device_with_root(Some(ROOT_ID));
    let folders = folders(&host, &actor);
    let [root, shared] = &folders;
    prepared_file().restore_onto(&host);
    let mut state = start_authed_engine(&host, &actor, true);

    let sent = send_new_note(&host, &mut state, &folders);
    assert_eq!(
        (
            is_opened_by(&sent, root, ROOT_CONTAINER_KEK),
            is_opened_by(&sent, shared, SHARED_KEK),
        ),
        (true, false)
    );
}

/// Without a valid root-signed proof, a new device learns its root only at sign-in.
#[test]
fn a_new_device_learns_its_root_at_the_sign_in_and_not_from_a_backup() {
    let (honest, _, _) = device_with_root(Some(ROOT_ID));
    let honest = BackupFile::of(&honest).with(&honest, "verified_session_roots");
    for (case, file) in [("honest", honest), ("prepared", prepared_file())] {
        let host = empty_new_device();
        file.restore_onto(&host);
        assert_eq!(root_without_a_session(&host), None, "{case}");

        let (_, _, actor) = setup_authed_engine(false);
        pin_identity(&host, &actor, IdentityPinProvenance::SelfPin);
        sign_in(&host, &actor);
        let known = ask_root(&host, ORG_ID, Some(USER_ID)).root_container_id;
        assert_eq!(known.as_deref(), Some(ROOT_ID), "{case}");
        assert_eq!(root_incidents(&host).len(), 0, "{case}");
    }
}

/// Bob's identity and his personal root folder in the file are real. Only the mark is not
/// that says "these are the user's own keys", and the user's own root is missing.
#[test]
fn a_backup_does_not_turn_somebody_elses_root_into_the_users() {
    let bob = LiveActor::new(78, BOBS_ORG, BOB, "device-bob");
    // A device that signed in before it knew its root has only Bob's on record.
    for own_root in [None, Some(ROOT_ID)] {
        let (host, _, _) = device_with_root(own_root);
        hold_root(&host, BOBS_ORG, BOBS_ROOT, BOB);
        pin_identity(&host, &bob, IdentityPinProvenance::Observed);
        assert_eq!(root_without_a_session(&host).as_deref(), own_root);

        let (elsewhere, _, _) = device_with_root(None);
        hold_root(&elsewhere, BOBS_ORG, BOBS_ROOT, BOB);
        pin_identity(&elsewhere, &bob, IdentityPinProvenance::SelfPin);
        let bobs = root_without_a_session(&elsewhere);
        assert_eq!(bobs.as_deref(), Some(BOBS_ROOT), "only the mark is false");
        let file = BackupFile::of(&elsewhere).without_folder(ROOT_ID);
        file.restore_onto(&host);
        assert_eq!(root_without_a_session(&host), None, "{own_root:?}");
    }
}

/// The user has founded the club too, and shares its root. Its id tells that it is not the
/// personal one. A file can leave out the personal one.
#[test]
fn a_backup_without_the_personal_root_does_not_choose_the_shared_one() {
    let (host, _, _) = device_with_root(Some(ROOT_ID));
    hold_club(&host);
    assert_eq!(root_without_a_session(&host).as_deref(), Some(ROOT_ID));

    let file = BackupFile::of(&host).without_folder(ROOT_ID);
    file.restore_onto(&host);
    assert_eq!(root_without_a_session(&host), None);
}

/// The server has taken back the club that the user founded. Its folder is gone from
/// this device, but not the record of who signed it.
#[test]
fn a_club_that_is_gone_does_not_hide_the_personal_root() {
    let (host, _, actor) = device_with_root(Some(ROOT_ID));
    let _ = store_root_proof(&host, ORG_ID, ROOT_ID, &actor);
    hold_club(&host);
    let storage = &mut HostStoragePort::new(&host);
    let _ = quarantine_containers_discovery(storage, &[(CLUB_ROOT, NOW)]).unwrap();
    assert_eq!(root_without_a_session(&host).as_deref(), Some(ROOT_ID));

    BackupFile::of(&host).restore_onto(&host);
    assert_eq!(root_without_a_session(&host).as_deref(), Some(ROOT_ID));
}

/// The server has taken back the user's personal root folder, or claims so, and the file
/// does not have it either.
#[test]
fn a_personal_root_that_is_gone_is_not_replaced_by_the_shared_one() {
    let (host, _, _) = device_with_root(Some(ROOT_ID));
    hold_club(&host);
    let storage = &mut HostStoragePort::new(&host);
    let _ = quarantine_containers_discovery(storage, &[(ROOT_ID, NOW)]).unwrap();
    assert_eq!(root_without_a_session(&host), None);

    BackupFile::of(&host).restore_onto(&host);
    assert_eq!(root_without_a_session(&host), None);
}

fn try_ask_root_with_key(
    host: &NativeCallbackHost,
    key: &str,
) -> Result<
    tearleads_proto::engine::v1::GetOrganizationRootResponse,
    crate::proto_dispatch::EngineProtoError,
> {
    crate::commands_session_root::get_organization_root_core(
        host,
        &tearleads_proto::engine::v1::GetOrganizationRootRequest {
            identity_trust_domain: "https://api.example".to_owned(),
            organization_id: String::new(),
            owner_user_id: None,
            root_signing_public_key: Some(key.to_owned()),
        },
    )
}

/// Restoring an older pre-replacement backup onto a device that has already
/// replaced its personal organization preserves `superseded_container_bindings`
/// so the replaced root is never revived offline.
#[test]
fn restoring_an_older_backup_does_not_revive_a_replaced_personal_root() {
    let (host, _, actor) = device_with_root(Some(ROOT_ID));
    let _ = store_root_proof(&host, ORG_ID, ROOT_ID, &actor);
    let pre_replacement_backup = BackupFile::of(&host);

    let storage = &mut HostStoragePort::new(&host);
    let _ = storage
        .exec(&SqlQuery {
            sql: r#"DELETE FROM "verified_session_roots" WHERE organization_id = ?1"#.to_owned(),
            bindings: vec![SqlValue::Text(ORG_ID.to_owned())],
        })
        .unwrap();
    record_superseded_container_binding(storage, ORG_ID, ORG_ID, NOW).unwrap();
    record_superseded_container_binding(storage, ROOT_ID, ORG_ID, NOW).unwrap();

    pre_replacement_backup.restore_onto(&host);
    assert_eq!(root_without_a_session(&host), None);
    let own_pk =
        tearleads_core::keying::base64::encode_canonical_base64(&actor.author.signer_public_key);
    assert_eq!(
        try_ask_root_with_key(&host, &own_pk)
            .unwrap()
            .local_root_container_id,
        None
    );
}

/// `find_known_root` falls back to `personal_root_proofs` only when the owner
/// has a `SelfPin` (never an `Observed` pin), before any network reply.
#[test]
fn find_known_root_uses_proof_only_with_self_pin_not_observed() {
    let (honest, _, actor) = device_with_root(Some(ROOT_ID));
    let _ = store_root_proof(&honest, ORG_ID, ROOT_ID, &actor);
    let fresh = empty_new_device();
    BackupFile::of(&honest).restore_onto(&fresh);

    pin_identity(&fresh, &actor, IdentityPinProvenance::Observed);
    assert_eq!(
        ask_root(&fresh, ORG_ID, Some(USER_ID)).root_container_id,
        None
    );

    pin_identity(&fresh, &actor, IdentityPinProvenance::SelfPin);
    assert_eq!(
        ask_root(&fresh, ORG_ID, Some(USER_ID))
            .root_container_id
            .as_deref(),
        Some(ROOT_ID)
    );

    // Caller-supplied key is rejected when a SelfPin for the same signer has a different key.
    let mismatch = empty_new_device();
    let other_key_same_user = LiveActor::new(79, ORG_ID, USER_ID, "device-other");
    pin_identity(
        &mismatch,
        &other_key_same_user,
        IdentityPinProvenance::SelfPin,
    );
    upsert_container(
        &mut HostStoragePort::new(&mismatch),
        &remote_root_row(ROOT_ID, ORG_ID),
    )
    .unwrap();
    let _ = store_root_proof(&mismatch, ORG_ID, ROOT_ID, &actor);
    let own_pk =
        tearleads_core::keying::base64::encode_canonical_base64(&actor.author.signer_public_key);
    assert_eq!(
        try_ask_root_with_key(&mismatch, &own_pk)
            .unwrap()
            .local_root_container_id,
        None
    );
}

/// `get_organization_root_core` rejects malformed or wrong-length `root_signing_public_key`.
#[test]
fn get_organization_root_rejects_malformed_or_wrong_length_root_signing_key() {
    let fresh = empty_new_device();
    let short_key = tearleads_core::keying::base64::encode_canonical_base64(&[0x55_u8; 32]);
    for bad in ["not!valid!base64", short_key.as_str()] {
        let err = try_ask_root_with_key(&fresh, bad).unwrap_err();
        assert_eq!(
            err.code,
            crate::proto_dispatch::EngineProtoError::invalid_argument("").code,
            "{bad}: {err:?}"
        );
        assert!(err.message.contains("rootSigningPublicKey"), "{err:?}");
    }
}
