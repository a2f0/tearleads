//! End-to-end mock-HTTP CLI tests for schema v9 online seeding and verification:
//! - `organizationName` rename on pre-existing `org-profile:{org_id}`
//! - Pre-existing app-bootstrapped `"You"` self-contact (`409` recovery + merge + push)
//! - `trash` container + trashed note verification
//! - `folder.icon`, `folder.linkedDocuments`, `folder.primaryDocument` (`primaryDocumentId`)
//! - `todo_list` (`id`, `parentRef`, `assigneeContact`, `dueOffsetDays`)
//! - `SeedV9Report` stdout summary + rerun idempotency + `tearleads verify-seed`

use std::fs;
use std::path::Path;

use loro::LoroDoc;
use serde_json::json;
use sha2::{Digest, Sha256};
use tearleads_client::repos::documents::find_document_by_server_id;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::crdt::document_shape::{initialize_document_kind, write_structured_fields};
use tearleads_engine::crdt::export_all_updates;
use tearleads_engine::seed::deterministic::derive_stable_document_id;
use tearleads_engine::seed::documents::SELF_CONTACT_LOCAL_ID_PREFIX;
use tearleads_engine::sync::hex_lower;
use tearleads_host::keychain::MemoryKeychain;
use tearleads_host::targets::TargetName;

use crate::args::GlobalOptions;
use crate::cli_transfer_mock_server::TransferMockServer;
use crate::cli_transfer_mock_state::StoredDoc;
use crate::cli_transfer_tests::make_transfer_env;
use crate::error::CliError;
use crate::io_ctx::{CliEnv, open_account_store, resolve_credential};
use crate::online_sync_mock_crypto::{CTR_ROOT, ORG_PERSONAL, USER_ID};
use crate::online_sync_mock_docs::{BuildDocSpec, build_document};
use crate::runner::run_cli;
use crate::test_support::{LoopbackHttpFactory, MockIo, TempDirGuard, argv};

pub(crate) fn write_v9_cli_dataset(dir: &Path) -> Result<(), CliError> {
    fs::create_dir_all(dir.join("tearleads"))?;
    let seed = json!({
        "schemaVersion": 10,
        "organizationName": "Reyes-Okafor Household",
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "owner": {
            "id": "maya-reyes",
            "fields": {
                "firstName": "Maya",
                "lastName": "Reyes",
                "email": "maya@reyes.example"
            }
        },
        "contacts": [
            {
                "id": "rosa-reyes",
                "fields": {
                    "firstName": "Rosa",
                    "lastName": "Reyes",
                    "phone": "555-0101"
                }
            }
        ],
        "notes": [
            {
                "id": "welcome-note",
                "favorite": true,
                "text": "Welcome Note\nSeeded by Rust CLI v9 test."
            }
        ],
        "files": [
            {
                "id": "home-todos",
                "kind": "todo_list",
                "fields": { "title": "Home Todos" },
                "attachments": [],
                "rows": [
                    {
                        "id": "t-parent",
                        "title": "Check porch lights",
                        "done": "0",
                        "assigneeContact": "maya-reyes",
                        "dueOffsetDays": "2"
                    },
                    {
                        "parentRef": "t-parent",
                        "title": "Buy LED bulbs",
                        "done": "0",
                        "assigneeContact": "maya-reyes",
                        "dueOffsetDays": "1"
                    }
                ]
            }
        ],
        "groups": [],
        "folders": [
            {
                "name": "Family",
                "icon": "theme:users",
                "favorite": true,
                "linkedDocuments": ["rosa-reyes"],
                "primaryDocument": "rosa-reyes",
                "notes": [
                    { "text": "Mom Care\nWeekly pharmacy check." }
                ]
            }
        ],
        "trash": {
            "notes": [
                { "text": "Old draft\nOutdated checklist." }
            ]
        }
    });
    let seed_bytes =
        serde_json::to_vec_pretty(&seed).map_err(|e| CliError::Runtime(e.to_string()))?;
    let seed_sha = hex_lower(&Sha256::digest(&seed_bytes));
    let expectations_bytes = b"{}\n";
    let expectations_sha = hex_lower(&Sha256::digest(expectations_bytes));
    fs::write(dir.join("tearleads/seed.json"), &seed_bytes)?;
    fs::write(dir.join("tearleads/expectations.json"), expectations_bytes)?;
    let manifest = json!({
        "asOf": "2026-10-01",
        "files": [
            {
                "bytes": expectations_bytes.len(),
                "path": "tearleads/expectations.json",
                "sha256": expectations_sha
            },
            {
                "bytes": seed_bytes.len(),
                "path": "tearleads/seed.json",
                "sha256": seed_sha
            }
        ]
    });
    let manifest_bytes =
        serde_json::to_vec_pretty(&manifest).map_err(|e| CliError::Runtime(e.to_string()))?;
    fs::write(dir.join("manifest.json"), manifest_bytes)?;
    Ok(())
}

fn write_minimal_bootstrap_dataset(dir: &Path) -> Result<(), CliError> {
    fs::create_dir_all(dir.join("tearleads"))?;
    let seed = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [],
        "notes": [],
        "files": [],
        "groups": [],
        "folders": []
    });
    let seed_bytes =
        serde_json::to_vec_pretty(&seed).map_err(|e| CliError::Runtime(e.to_string()))?;
    let seed_sha = hex_lower(&Sha256::digest(&seed_bytes));
    let expectations_bytes = b"{}\n";
    let expectations_sha = hex_lower(&Sha256::digest(expectations_bytes));
    fs::write(dir.join("tearleads/seed.json"), &seed_bytes)?;
    fs::write(dir.join("tearleads/expectations.json"), expectations_bytes)?;
    let manifest = json!({
        "asOf": "2026-10-01",
        "files": [
            {
                "bytes": expectations_bytes.len(),
                "path": "tearleads/expectations.json",
                "sha256": expectations_sha
            },
            {
                "bytes": seed_bytes.len(),
                "path": "tearleads/seed.json",
                "sha256": seed_sha
            }
        ]
    });
    fs::write(
        dir.join("manifest.json"),
        serde_json::to_vec_pretty(&manifest).map_err(|e| CliError::Runtime(e.to_string()))?,
    )?;
    Ok(())
}

fn seed_server_doc(
    server: &TransferMockServer,
    container_id: &str,
    doc_id: &str,
    kind: &str,
    fields: &[(&str, &str)],
    dek_seed: u8,
    update_id: &str,
) -> Result<(), CliError> {
    let doc = LoroDoc::new();
    doc.set_peer_id(202)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    initialize_document_kind(&doc, kind).map_err(|e| CliError::Runtime(e.to_string()))?;
    let mut patch = StringMap::new();
    for &(k, v) in fields {
        patch.insert(k.to_owned(), Some(v.to_owned()));
    }
    write_structured_fields(&doc, &patch).map_err(|e| CliError::Runtime(e.to_string()))?;
    doc.commit();
    let loro_bytes = export_all_updates(&doc).map_err(|e| CliError::Runtime(e.to_string()))?;

    let mut st = server
        .state
        .lock()
        .map_err(|_| CliError::Runtime("mock server lock poisoned".to_owned()))?;
    let chain = st.container_chain(container_id);
    let leaf = *chain
        .last()
        .ok_or_else(|| CliError::Runtime(format!("missing container {container_id}")))?;
    let leaf_mh = leaf.manifest_hash.clone();
    let kek_epoch_id = leaf
        .kek_level
        .get("containerKeyEpochId")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("epoch-root-1")
        .to_owned();
    let kek_pk_b64 = leaf
        .bundle
        .pointer("/state/containerKeyPublicKey")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| CliError::Runtime("missing containerKeyPublicKey".to_owned()))?;
    let kek_pk = decode_canonical_base64(kek_pk_b64)
        .ok_or_else(|| CliError::Runtime("invalid base64 containerKeyPublicKey".to_owned()))?;
    let auth_owned: Vec<String> = chain.iter().map(|c| c.manifest_hash.clone()).collect();
    let auth_hashes: Vec<&str> = auth_owned.iter().map(String::as_str).collect();
    let built = build_document(
        &st.fx,
        &BuildDocSpec {
            doc_id,
            org_id: ORG_PERSONAL,
            container_id,
            container_manifest_hash: &leaf_mh,
            container_kek_epoch_id: &kek_epoch_id,
            container_kek_pk: &kek_pk,
            authorizing_hashes: &auth_hashes,
            dek_seed,
            loro_bytes: &loro_bytes,
            update_id,
        },
    )?;
    let _ = st.docs.insert(
        doc_id.to_owned(),
        StoredDoc {
            id: built.id,
            org_id: built.org_id,
            container_id: built.container_id,
            manifest_hash: built.manifest_hash,
            bundle: built.bundle,
            history: Vec::new(),
            kek_targets: built.kek_targets,
            content_key_bundle: built.content_key_bundle,
            updates: vec![built.sync_update],
        },
    );
    Ok(())
}

pub(crate) fn preseed_bootstrap_docs(
    server: &TransferMockServer,
    env: &mut CliEnv<MemoryKeychain, LoopbackHttpFactory>,
    tmp: &TempDirGuard,
) -> Result<(String, String), CliError> {
    let bootstrap_dir = tmp.path().join("bootstrap");
    write_minimal_bootstrap_dataset(&bootstrap_dir)?;
    let mut boot_io = MockIo::new();
    run_cli(
        &argv(&[
            "seed",
            "--env",
            "development",
            "--ephemeral",
            "--dataset-dir",
            &bootstrap_dir.to_string_lossy(),
        ]),
        env,
        &mut boot_io,
    )?;

    let org_profile_id = derive_stable_document_id(&format!("org-profile:{ORG_PERSONAL}"));
    seed_server_doc(
        server,
        CTR_ROOT,
        &org_profile_id,
        "organization_profile",
        &[("name", "Personal Org")],
        0x79,
        "55555555-5555-4555-8555-000000000010",
    )?;

    let (root_fp, contacts_id) = {
        let st = server
            .state
            .lock()
            .map_err(|_| CliError::Runtime("lock".to_owned()))?;
        let cid = st
            .containers
            .values()
            .find(|c| c.system_slot.is_some())
            .map(|c| c.id.clone())
            .ok_or_else(|| CliError::Runtime("missing bootstrapped Contacts container".into()))?;
        (st.fx.root_sign_fp.clone(), cid)
    };
    let self_doc_id =
        derive_stable_document_id(&format!("{SELF_CONTACT_LOCAL_ID_PREFIX}{root_fp}"));
    seed_server_doc(
        server,
        &contacts_id,
        &self_doc_id,
        "contact",
        &[("firstName", "You"), ("isSelf", "1"), ("userId", USER_ID)],
        0x7a,
        "55555555-5555-4555-8555-000000000011",
    )?;
    Ok((org_profile_id, self_doc_id))
}

fn assert_doc_updates(
    server: &TransferMockServer,
    doc_id: &str,
    expected: usize,
) -> Result<(), CliError> {
    let st = server
        .state
        .lock()
        .map_err(|_| CliError::Runtime("lock".to_owned()))?;
    assert_eq!(st.docs.get(doc_id).map(|d| d.updates.len()), Some(expected));
    Ok(())
}

#[test]
fn mock_http_seed_v9_renames_org_links_primary_merges_self_contact_and_verifies()
-> Result<(), CliError> {
    let server = TransferMockServer::start(0x73, TargetName::Development.api_origin().to_owned())?;
    let tmp = TempDirGuard::new("seed-v9-cli-e2e")?;
    let data_dir = tmp.path().join("data");
    let dataset_dir = tmp.path().join("v9-genesis");
    fs::create_dir_all(&data_dir)?;
    write_v9_cli_dataset(&dataset_dir)?;
    let dataset_arg = dataset_dir.to_string_lossy().into_owned();
    let mut env = make_transfer_env(Some(data_dir), &server, 0x73)?;
    let (org_profile_id, self_doc_id) = preseed_bootstrap_docs(&server, &mut env, &tmp)?;

    // First `tearleads seed`: merges self-contact, renames org-profile, creates Trash +
    // Family, links Rosa into Family, sets primaryDocumentId.
    let seed_args = argv(&[
        "seed",
        "--env",
        "development",
        "--ephemeral",
        "--dataset-dir",
        &dataset_arg,
    ]);
    let mut io1 = MockIo::new();
    run_cli(&seed_args, &mut env, &mut io1)?;
    let out1 = io1.stdout_str();
    assert!(
        out1.contains("Applied v9 enhancements: 1 document link, 1 primary document."),
        "expected v9 summary in stdout: {out1}"
    );
    assert_doc_updates(&server, &org_profile_id, 2)?;
    assert_doc_updates(&server, &self_doc_id, 2)?;

    // Second `tearleads seed` is idempotent: no new org-profile or self-contact updates.
    let mut io2 = MockIo::new();
    run_cli(&seed_args, &mut env, &mut io2)?;
    let out2 = io2.stdout_str();
    assert!(
        !out2.contains("Applied v9 enhancements:"),
        "expected 0 new v9 mutations on rerun: {out2}"
    );
    assert_doc_updates(&server, &org_profile_id, 2)?;
    assert_doc_updates(&server, &self_doc_id, 2)?;

    // `verify-seed` verifies the merged owner self-contact, root docs, todo_list, and Trash.
    let mut io_verify = MockIo::new();
    run_cli(
        &argv(&[
            "verify-seed",
            "--env",
            "development",
            "--dataset-dir",
            &dataset_arg,
        ]),
        &mut env,
        &mut io_verify,
    )?;
    let verify_out = io_verify.stdout_str();
    assert!(
        verify_out.contains("Verified 5 documents, 0 attachments and 0 plaintext bytes."),
        "unexpected verify-seed output: {verify_out}"
    );
    Ok(())
}

fn inject_write_sync_failure(server: &TransferMockServer, doc_id: &str) -> Result<(), CliError> {
    let mut st = server
        .state
        .lock()
        .map_err(|_| CliError::Runtime("lock".to_owned()))?;
    let _ = st.fail_next_write_sync.insert(doc_id.to_owned(), 1);
    Ok(())
}

#[test]
fn mock_http_seed_v9_retries_failed_pushes_on_persistent_store_and_preserves_lsn()
-> Result<(), CliError> {
    let server = TransferMockServer::start(0x74, TargetName::Development.api_origin().to_owned())?;
    let tmp = TempDirGuard::new("seed-v9-cli-retry")?;
    let data_dir = tmp.path().join("data");
    let dataset_dir = tmp.path().join("v9-genesis");
    fs::create_dir_all(&data_dir)?;
    write_v9_cli_dataset(&dataset_dir)?;
    let dataset_arg = dataset_dir.to_string_lossy().into_owned();
    let mut env = make_transfer_env(Some(data_dir), &server, 0x74)?;
    let (org_profile_id, self_doc_id) = preseed_bootstrap_docs(&server, &mut env, &tmp)?;
    inject_write_sync_failure(&server, &self_doc_id)?;
    inject_write_sync_failure(&server, &org_profile_id)?;

    // Persistent store (no `--ephemeral`): run 1 fails pushing merged owner self-contact.
    let seed_args = argv(&[
        "seed",
        "--env",
        "development",
        "--dataset-dir",
        &dataset_arg,
    ]);
    assert!(run_cli(&seed_args, &mut env, &mut MockIo::new()).is_err());
    assert_doc_updates(&server, &self_doc_id, 1)?;

    // Run 2 retries the queued owner merge (even though seedTag is already in local tail),
    // settles it on the server, then fails on org-profile push.
    assert!(run_cli(&seed_args, &mut env, &mut MockIo::new()).is_err());
    assert_doc_updates(&server, &self_doc_id, 2)?;
    assert_doc_updates(&server, &org_profile_id, 1)?;

    // Family container was already created on Run 2; inject 500 on its `primaryDocumentId` push.
    let family_meta_id = {
        let st = server
            .state
            .lock()
            .map_err(|_| CliError::Runtime("lock".to_owned()))?;
        st.containers
            .values()
            .find(|c| c.id != CTR_ROOT && c.system_slot.is_none())
            .map(|c| c.meta_doc_id.clone())
            .ok_or_else(|| CliError::Runtime("expected Family container after Run 2".to_owned()))?
    };
    inject_write_sync_failure(&server, &family_meta_id)?;

    // Run 3 settles queued org-profile rename, then fails on Family primaryDocumentId push.
    assert!(run_cli(&seed_args, &mut env, &mut MockIo::new()).is_err());
    assert_doc_updates(&server, &org_profile_id, 2)?;

    // Run 4 settles queued Family primaryDocumentId update on the same persistent store.
    let mut io4 = MockIo::new();
    run_cli(&seed_args, &mut env, &mut io4)?;
    {
        let st = server
            .state
            .lock()
            .map_err(|_| CliError::Runtime("lock".to_owned()))?;
        assert_eq!(
            st.meta_docs.get(&family_meta_id).map(|d| d.updates.len()),
            Some(2),
            "expected Family metadata primaryDocumentId update settled on server after retry"
        );
    }
    assert_doc_updates(&server, &self_doc_id, 2)?;

    // Confirm persistent SQLite retained `last_commit_lsn` and `committed_version` on self-contact.
    let global = GlobalOptions {
        target: TargetName::Development,
        ..GlobalOptions::default()
    };
    let cred = resolve_credential(&env, &global, &mut MockIo::new())?;
    let mut store = open_account_store(&env, &global, &cred)?;
    let row = find_document_by_server_id(store.db_mut(), "documents", &self_doc_id)?
        .ok_or_else(|| CliError::Runtime("missing persisted self-contact row".to_owned()))?;
    assert_eq!(row.last_commit_lsn.as_deref(), Some("0/20"));
    assert!(row.committed_version.is_some());
    store.close_now();
    Ok(())
}

#[test]
fn retry_on_stale_seed_state_retries_partial_work_and_enforces_retry_cap() {
    use tearleads_engine::seed::SeedError;
    use tearleads_engine::sync::SyncError;
    use tearleads_engine::sync::recipient_checkpoints::Recipient;

    use crate::recovery::{MAX_STALE_SEED_RETRIES, retry_on_stale_seed_state};

    let stale = || {
        CliError::Seed(SeedError::Sync(SyncError::RecipientBehind(
            Recipient::User("user-owner".to_owned()),
        )))
    };

    // Partial commit succeeds on retry without duplicating already-committed step 1.
    let mut ctx = (0_usize, 0_usize, Vec::<String>::new());
    let done = retry_on_stale_seed_state(
        &mut ctx,
        |(step1_commits, step2_commits, refreshed)| {
            if *step1_commits == 0 {
                *step1_commits += 1;
            }
            if refreshed.is_empty() {
                return Err(stale());
            }
            *step2_commits += 1;
            Ok((*step1_commits, *step2_commits))
        },
        |(_, _, refreshed), recovery, attempt| {
            refreshed.push(format!("{}#{attempt}", recovery.user_ids.join(",")));
            Ok(true)
        },
    );
    assert_eq!(done.ok(), Some((1, 1)));
    assert_eq!(ctx.2, vec!["user-owner#1"]);

    // Non-stale errors return immediately without triggering a refresh.
    let mut refreshes = 0_usize;
    let non_stale = retry_on_stale_seed_state(
        &mut refreshes,
        |_| Err::<(), _>(CliError::Runtime("boom".to_owned())),
        |r, _, _| {
            *r += 1;
            Ok(true)
        },
    );
    assert!(non_stale.is_err());
    assert_eq!(refreshes, 0);

    // Persistent stale-user errors stop strictly after MAX_STALE_SEED_RETRIES refreshes.
    let mut counts = (0_usize, 0_usize);
    let capped = retry_on_stale_seed_state(
        &mut counts,
        |(attempts, _)| {
            *attempts += 1;
            Err::<(), _>(stale())
        },
        |(_, refresh_calls), _, _| {
            *refresh_calls += 1;
            Ok(true)
        },
    );
    assert!(capped.is_err());
    assert_eq!(counts.0, MAX_STALE_SEED_RETRIES + 1);
    assert_eq!(counts.1, MAX_STALE_SEED_RETRIES);
}
