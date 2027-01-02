use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use loro::LoroDoc;
use tearleads_client::ports::{SqlQuery, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::attachments::{
    AttachmentBlobProjectionRecord, upsert_attachment_blob_projection,
};
use tearleads_client::repos::containers::upsert_container;
use tearleads_client::repos::documents::upsert_document;
use tearleads_client::repos::history::{
    DocumentHistoryUpdate, HistoryUpdateState, SettledTailOrigin, append_history_updates,
};
use tearleads_core::hash::sha256_bytes;
use tearleads_engine::blobs::BlobStorePort;
use tearleads_engine::crdt::document_shape::{
    DocumentAttachment, DocumentRowAttribution, add_document_attachments, initialize_document_kind,
    set_document_text, upsert_document_row, write_structured_fields,
};
use tearleads_engine::crdt::{
    create_document_with_peer_id, encode_base64, encode_version_vector, export_all_updates,
};
use tearleads_engine::materializer::{
    DocumentMaterializationInput, materialize_document_projections,
};
use tearleads_engine::sync::hex_lower;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::disk_paths::{clear_store, store_location};
use tearleads_host::identity_index::SavedIdentity;
use tearleads_host::identity_store::RecoveryKeyStore;
use tearleads_host::keychain::MemoryKeychain;
use tearleads_host::targets::TargetName;
use zeroize::Zeroizing;

use crate::error::CliError;
use crate::io_ctx::CliEnv;
use crate::runner::{NativeHttpFactory, run_cli};
use crate::test_support::{
    MockIo, TempDirGuard, TestIdentity, argv, env_with_keys, local_document, local_folder,
    make_identity, run_on, run_stdout, run_with_secret,
};

const NOW: &str = "2026-04-01T12:00:00.000Z";

/// Stores `doc` as a synced document of `container_id`, with its history and projections.
pub(crate) fn store_synced_doc(
    store: &mut NativeAccountStore,
    doc: &LoroDoc,
    local_id: &str,
    document_id: &str,
    container_id: &str,
) -> Result<(), CliError> {
    let updates = export_all_updates(doc).map_err(CliError::runtime)?;
    let vv = encode_version_vector(doc);
    let _ = upsert_document(
        store.db_mut(),
        &local_document(local_id, document_id, vv, NOW),
    )?;
    append_history_updates(
        store.db_mut(),
        &[DocumentHistoryUpdate {
            id: format!("seed:{local_id}"),
            app_kind: "documents".to_owned(),
            local_id: local_id.to_owned(),
            update_data: encode_base64(&updates),
            created_at: NOW.to_owned(),
            state: HistoryUpdateState::SettledTail {
                origin: SettledTailOrigin::Remote,
                rekey_count: 0,
            },
        }],
    )?;
    let _ = materialize_document_projections(
        store.db_mut(),
        doc,
        &DocumentMaterializationInput {
            local_id,
            document_id: Some(document_id),
            container_id: Some(container_id),
            organization_id: Some("org-1"),
            icon: None,
            updated_at: NOW,
        },
    )
    .map_err(CliError::runtime)?;
    Ok(())
}

/// A binary attachment whose content is `payload`.
pub(crate) fn binary_attachment(slot_id: &str, name: &str, payload: &[u8]) -> DocumentAttachment {
    DocumentAttachment {
        slot_id: slot_id.to_owned(),
        name: name.to_owned(),
        mime_type: Some("application/octet-stream".to_owned()),
        byte_length: u64::try_from(payload.len()).unwrap_or(0),
        content_sha256: hex_lower(&sha256_bytes(payload)),
    }
}

/// Records that the blob store holds the content of `attachment` at `storage_key`.
pub(crate) fn record_stored_blob(
    db: &mut impl StoragePort,
    local_id: &str,
    attachment: &DocumentAttachment,
    blob_id: &str,
    storage_key: &str,
) -> Result<(), CliError> {
    upsert_attachment_blob_projection(
        db,
        &AttachmentBlobProjectionRecord {
            local_id: local_id.to_owned(),
            slot_id: attachment.slot_id.clone(),
            blob_id: Some(blob_id.to_owned()),
            storage_key: storage_key.to_owned(),
            mime_type: attachment.mime_type.clone(),
            byte_length: i64::try_from(attachment.byte_length).unwrap_or(0),
            content_sha256: attachment.content_sha256.clone(),
            updated_at: NOW.to_owned(),
            detached_at: None,
        },
    )?;
    Ok(())
}

struct SeedDocSpec<'a> {
    local_id: &'a str,
    container_id: &'a str,
    kind: &'a str,
    text: &'a str,
    fields: &'a BTreeMap<String, Option<String>>,
    rows: &'a [(&'a str, &'a str, &'a str)],
    attachments: &'a [DocumentAttachment],
}

fn seed_doc(store: &mut NativeAccountStore, spec: &SeedDocSpec<'_>) -> Result<(), CliError> {
    let doc = create_document_with_peer_id(42).map_err(CliError::runtime)?;
    initialize_document_kind(&doc, spec.kind).map_err(CliError::runtime)?;
    if !spec.text.is_empty() {
        set_document_text(&doc, spec.text).map_err(CliError::runtime)?;
    }
    if !spec.fields.is_empty() {
        let map = tearleads_core::canonical::StringMap::from_pairs(
            spec.fields.iter().map(|(k, v)| (k.clone(), v.clone())),
        );
        write_structured_fields(&doc, &map).map_err(CliError::runtime)?;
    }
    for (row_id, key, val) in spec.rows {
        let mut cells = tearleads_core::canonical::StringMap::new();
        cells.insert("key".to_owned(), (*key).to_owned());
        cells.insert("value".to_owned(), (*val).to_owned());
        upsert_document_row(
            &doc,
            row_id,
            &cells,
            &DocumentRowAttribution {
                user_id: "user-1".to_owned(),
                at: NOW.to_owned(),
            },
        )
        .map_err(CliError::runtime)?;
    }
    if !spec.attachments.is_empty() {
        add_document_attachments(&doc, spec.attachments).map_err(CliError::runtime)?;
    }
    let server_id = format!("srv-{}", spec.local_id);
    store_synced_doc(store, &doc, spec.local_id, &server_id, spec.container_id)
}

pub(crate) fn seed_rich_account_store(data_dir: &Path, id: &TestIdentity) -> Result<(), CliError> {
    let mut store = id.open_store(data_dir, TargetName::Production)?;

    upsert_container(
        store.db_mut(),
        &local_folder("c-projects", "org-1", "Projects", NOW),
    )?;

    let blob_payload = b"hello-encrypted-attachment-bytes";
    let att = binary_attachment("slot-diag", "diagram.bin", blob_payload);
    let note_fields = BTreeMap::new();
    seed_doc(
        &mut store,
        &SeedDocSpec {
            local_id: "doc-plan",
            container_id: "c-projects",
            kind: "note",
            text: "Plan\n\nInitial body\n",
            fields: &note_fields,
            rows: &[],
            attachments: std::slice::from_ref(&att),
        },
    )?;

    let mut env_fields = BTreeMap::new();
    env_fields.insert("fileName".to_owned(), Some("prod.env".to_owned()));
    seed_doc(
        &mut store,
        &SeedDocSpec {
            local_id: "doc-env",
            container_id: "c-projects",
            kind: "env_file",
            text: "",
            fields: &env_fields,
            rows: &[("row-1", "API_KEY", "secret-val")],
            attachments: &[],
        },
    )?;

    let (db, blobs) = store.split_mut();
    blobs
        .write_blob("blob-key-1", blob_payload)
        .map_err(CliError::runtime)?;
    record_stored_blob(db, "doc-plan", &att, "blob-1", "blob-key-1")?;
    store.close_now();
    Ok(())
}

pub(crate) fn make_saved_env(
    data_dir: PathBuf,
    id: &TestIdentity,
) -> Result<CliEnv<MemoryKeychain, NativeHttpFactory>, CliError> {
    let key_store = RecoveryKeyStore::new(MemoryKeychain::default());
    let _ = key_store.save_identity(
        TargetName::Production,
        SavedIdentity {
            signing_fingerprint: id.fingerprint.clone(),
            user_id: "user-1".to_owned(),
            label: Some("main".to_owned()),
        },
        &Zeroizing::new(id.phrase.clone()),
    )?;
    Ok(env_with_keys(key_store, NativeHttpFactory, Some(data_dir)))
}

/// The folder "Projects" waits to be moved, and a file that is gone to be uploaded.
fn put_waiting_work(data_dir: &Path, id: &TestIdentity) -> Result<(), CliError> {
    let (target, fingerprint) = (TargetName::Production, &id.fingerprint);
    let mut store = NativeAccountStore::open_persistent(
        data_dir,
        target,
        fingerprint,
        &id.secret_key,
        1_700_000_000_000,
    )?;
    let put = [
        "INSERT INTO local_intents(id,lane,intent_type,subject_id,target_container_id,sync_status,created_at,updated_at) VALUES ('move','container.move','container.move','c-projects','c-gone','pending','now','now')",
        "INSERT INTO document_pending_attachments(local_id,slot_id,name,storage_key,byte_length,content_sha256,created_at) VALUES ('doc-plan','slot-gone','gone.txt','gone',1,'sha','now')",
    ]
    .map(|sql| {
        store.db_mut().exec(&SqlQuery {
            sql: sql.to_owned(),
            bindings: Vec::new(),
        })
    });
    store.close_now();
    for result in put {
        let _ = result.map_err(RepoError::Storage)?;
    }
    Ok(())
}

#[test]
fn backup_inspect_restore_roundtrip_and_overwrite_guards() -> Result<(), CliError> {
    let id = make_identity(0x44)?;
    let (tmp, data_dir) = TempDirGuard::with_data_dir("backup")?;
    seed_rich_account_store(&data_dir, &id)?;
    put_waiting_work(&data_dir, &id)?;
    let mut env = make_saved_env(data_dir.clone(), &id)?;

    let archive = tmp.path().join("vault.tbu");
    let archive_s = archive.to_string_lossy().into_owned();

    // 1. Encrypted offline backup export + 0600 permissions.
    let bk_io = run_with_secret(
        &mut env,
        "correct horse battery staple",
        &["backup", &archive_s, "--offline"],
    )?;
    assert!(bk_io.stdout_str().contains("Wrote "));
    assert!(bk_io.stdout_str().contains("1 blobs"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&archive)?.permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    // 2. Overwrite refused without --force with explicit error; allowed with --force.
    let no_force_err = run_with_secret(
        &mut env,
        "correct horse battery staple",
        &["backup", &archive_s, "--offline"],
    )
    .err();
    assert!(
        matches!(no_force_err, Some(CliError::Runtime(ref msg)) if msg.contains("already exists; pass --force to overwrite")),
        "expected overwrite refusal, got {no_force_err:?}"
    );

    let _ = run_with_secret(
        &mut env,
        "correct horse battery staple",
        &["backup", &archive_s, "--offline", "--force"],
    )?;

    // 3. Unencrypted backup emits stderr warning.
    let plain = tmp.path().join("plain.tbu");
    let plain_s = plain.to_string_lossy().into_owned();
    let plain_io = run_on(
        &mut env,
        MockIo::new(),
        &["backup", &plain_s, "--offline", "--no-password"],
    )?;
    assert!(plain_io.stderr.iter().any(|l| l.contains("not encrypted")));

    // 4. Inspect refuses wrong password with Backup codec error and succeeds with right password.
    let wrong_pw_err = run_with_secret(
        &mut env,
        "wrong-password",
        &["restore", &archive_s, "--inspect"],
    )
    .err();
    assert!(
        matches!(wrong_pw_err, Some(CliError::Backup(_))),
        "expected Backup authentication error on wrong password, got {wrong_pw_err:?}"
    );

    let inspect_io = run_with_secret(
        &mut env,
        "correct horse battery staple",
        &["restore", &archive_s, "--inspect"],
    )?;
    let inspect_out = inspect_io.stdout_str();
    assert!(inspect_out.contains("encrypted   yes"));
    assert!(inspect_out.contains(&id.fingerprint));

    // 5. Restore without --force fails with exit_code 2 BEFORE prompting for secret.
    let err = run_stdout(&mut env, &["restore", &archive_s]).err();
    assert!(matches!(err, Some(CliError::Usage(_))));

    // 6. Clear local store, restore --force, and verify restored SQLite + blob bytes!
    let loc = store_location(&data_dir, TargetName::Production, &id.fingerprint)?;
    assert!(clear_store(&loc)?);

    let restore_io = run_with_secret(
        &mut env,
        "correct horse battery staple",
        &["restore", &archive_s, "--force"],
    )?;
    assert!(restore_io.stdout_str().contains("Restored "));
    for left_out in [
        "Left out 1 move or link not sent before the backup.",
        "Left out 1 attachment not uploaded before the backup, which does not have the content.",
    ] {
        assert!(restore_io.stdout_str().contains(left_out), "{left_out}");
    }

    let cat_blob = run_on(
        &mut env,
        MockIo::new(),
        &["fs", "cat", "/Projects/Plan.md.attachments/diagram.bin"],
    )?;
    assert_eq!(cat_blob.stdout, b"hello-encrypted-attachment-bytes");
    Ok(())
}

#[test]
fn interactive_backup_password_confirm_and_cross_identity_restore_guards() -> Result<(), CliError> {
    let alice = make_identity(0x77)?;
    let bob = make_identity(0x88)?;
    let (tmp, data_dir) = TempDirGuard::with_data_dir("cross-id")?;
    seed_rich_account_store(&data_dir, &alice)?;
    let mut env = make_saved_env(data_dir.clone(), &alice)?;
    let _ = env.key_store.save_identity(
        TargetName::Production,
        SavedIdentity {
            signing_fingerprint: bob.fingerprint.clone(),
            user_id: "user-bob".to_owned(),
            label: Some("bob".to_owned()),
        },
        &Zeroizing::new(bob.phrase.clone()),
    )?;

    let archive = tmp.path().join("alice.tbu");
    let archive_s = archive.to_string_lossy().into_owned();

    // 1. Interactive TTY backup refuses mismatched password confirmation.
    let mut mismatch_io = MockIo::on_terminal(&["pw-one", "pw-two"], &[]);
    let mismatch_err = run_cli(
        &argv(&["backup", &archive_s, "--offline", "--identity", "main"]),
        &mut env,
        &mut mismatch_io,
    )
    .err();
    assert!(
        matches!(mismatch_err, Some(CliError::Runtime(ref m)) if m.contains("do not match")),
        "expected password mismatch refusal, got {mismatch_err:?}"
    );
    assert!(!archive.exists());

    // 2. Matching TTY confirmation writes Alice's archive (unencrypted for fast cross-id check).
    let _ = run_stdout(
        &mut env,
        &[
            "backup",
            &archive_s,
            "--offline",
            "--identity",
            "main",
            "--no-password",
        ],
    )?;

    // 3. Interactive restore of Alice's backup into Bob without --force MUST refuse!
    let mut cross_refuse_io = MockIo::on_terminal(&[], &["yes"]);
    let cross_err = run_cli(
        &argv(&["restore", &archive_s, "--identity", "bob"]),
        &mut env,
        &mut cross_refuse_io,
    )
    .err();
    assert!(
        matches!(cross_err, Some(CliError::Runtime(ref m)) if m.contains("backup belongs to identity")),
        "expected cross-identity refusal, got {cross_err:?}"
    );

    // 3b. Interactive restore of Alice's backup into Alice cancelled on "no".
    let mut cancel_io = MockIo::on_terminal(&[], &["no"]);
    let cancel_err = run_cli(
        &argv(&["restore", &archive_s, "--identity", "main"]),
        &mut env,
        &mut cancel_io,
    )
    .err();
    assert!(
        matches!(cancel_err, Some(CliError::Runtime(ref m)) if m.contains("cancelled")),
        "expected interactive restore cancellation, got {cancel_err:?}"
    );

    // 4. Forced restore of Alice's backup into Bob warns loudly on stderr and succeeds.
    let cross_force_io = run_on(
        &mut env,
        MockIo::new(),
        &["restore", &archive_s, "--identity", "bob", "--force"],
    )?;
    assert!(
        cross_force_io
            .stderr
            .iter()
            .any(|l| l.contains("Warning: restoring backup from identity")),
        "expected cross-identity warning on stderr, got {:?}",
        cross_force_io.stderr
    );
    Ok(())
}
