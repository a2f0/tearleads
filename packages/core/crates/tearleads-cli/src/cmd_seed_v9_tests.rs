//! End-to-end mock-HTTP CLI tests for schema v9 online seeding and verification:
//! - `organizationName` rename on pre-existing `org-profile:{org_id}`
//! - Pre-existing app-bootstrapped `"You"` self-contact (`409` recovery + merge + push)
//! - `trash` container + trashed note verification
//! - `folder.icon`, `folder.linkedDocuments`, `folder.primaryDocument` (`primaryDocumentId`)
//! - `todo_list` (`id`, `parentRef`, `assigneeContact`, `dueOffsetDays`)
//! - `SeedV9Report` stdout summary + rerun idempotency + `tearleads verify-seed`

use std::fs;
use std::path::{Path, PathBuf};

use loro::LoroDoc;
use serde_json::json;
use tearleads_client::repos::documents::find_document_by_server_id;
use tearleads_core::canonical::StringMap;
use tearleads_core::keying::base64::decode_canonical_base64;
use tearleads_engine::crdt::document_shape::{initialize_document_kind, write_structured_fields};
use tearleads_engine::crdt::export_all_updates;
use tearleads_engine::seed::deterministic::derive_stable_document_id;
use tearleads_engine::seed::documents::SELF_CONTACT_LOCAL_ID_PREFIX;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::keychain::MemoryKeychain;
use tearleads_host::targets::TargetName;

use crate::args::GlobalOptions;
use crate::cli_transfer_mock_server::TransferMockServer;
use crate::cli_transfer_mock_state::{StoredContainer, StoredDoc};
use crate::cli_transfer_tests::make_transfer_env;
use crate::error::CliError;
use crate::io_ctx::{CliEnv, open_account_store, resolve_credential};
use crate::online_sync_mock_crypto::{CTR_ROOT, ORG_PERSONAL, USER_ID};
use crate::online_sync_mock_docs::{BuildDocSpec, build_document};
use crate::runner::run_cli;
use crate::test_support::{LoopbackHttpFactory, MockIo, TempDirGuard, argv, write_seed_dataset};

pub(crate) fn write_v9_cli_dataset(dir: &Path) -> Result<(), CliError> {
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
    write_seed_dataset(dir, &seed)
}

fn write_minimal_bootstrap_dataset(dir: &Path) -> Result<(), CliError> {
    let seed = json!({
        "schemaVersion": 10,
        "identitySeedPhrase": "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
        "contacts": [],
        "notes": [],
        "files": [],
        "groups": [],
        "folders": []
    });
    write_seed_dataset(dir, &seed)
}

/// A document of `kind` whose `fields` were written by `peer_id`.
pub(crate) fn structured_doc(
    peer_id: u64,
    kind: &str,
    fields: &[(&str, &str)],
) -> Result<LoroDoc, CliError> {
    let doc = LoroDoc::new();
    doc.set_peer_id(peer_id)
        .map_err(|e| CliError::Runtime(e.to_string()))?;
    initialize_document_kind(&doc, kind).map_err(|e| CliError::Runtime(e.to_string()))?;
    write_fields(&doc, fields)?;
    Ok(doc)
}

/// Writes `fields` to `doc` as one commit.
pub(crate) fn write_fields(doc: &LoroDoc, fields: &[(&str, &str)]) -> Result<(), CliError> {
    let patch: StringMap<Option<String>> = fields
        .iter()
        .map(|&(k, v)| (k.to_owned(), Some(v.to_owned())))
        .collect();
    write_structured_fields(doc, &patch).map_err(|e| CliError::Runtime(e.to_string()))?;
    doc.commit();
    Ok(())
}

/// The id of a folder's key epoch, and its public key.
pub(crate) fn container_key(container: &StoredContainer) -> Result<(String, Vec<u8>), CliError> {
    let missing = |name: &str| CliError::Runtime(format!("missing {name}"));
    let epoch_id = container
        .kek_level
        .get("containerKeyEpochId")
        .and_then(serde_json::Value::as_str)
        .ok_or_else(|| missing("containerKeyEpochId"))?;
    let public_key = container
        .bundle
        .pointer("/state/containerKeyPublicKey")
        .and_then(serde_json::Value::as_str)
        .and_then(decode_canonical_base64)
        .ok_or_else(|| missing("containerKeyPublicKey"))?;
    Ok((epoch_id.to_owned(), public_key))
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
    let doc = structured_doc(202, kind, fields)?;
    let loro_bytes = export_all_updates(&doc).map_err(|e| CliError::Runtime(e.to_string()))?;

    let mut st = server.lock()?;
    let chain = st.container_chain(container_id);
    let leaf = *chain
        .last()
        .ok_or_else(|| CliError::Runtime(format!("missing container {container_id}")))?;
    let leaf_mh = leaf.manifest_hash.clone();
    let (kek_epoch_id, kek_pk) = container_key(leaf)?;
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

/// A mock server with the documents of a new account, and the v9 dataset on disk.
pub(crate) struct V9Bench {
    pub(crate) env: CliEnv<MemoryKeychain, LoopbackHttpFactory>,
    dataset_dir: PathBuf,
    pub(crate) org_profile_id: String,
    pub(crate) self_doc_id: String,
    _tmp: TempDirGuard,
    pub(crate) server: TransferMockServer,
}

impl V9Bench {
    pub(crate) fn start(fill: u8, name: &str) -> Result<Self, CliError> {
        let server =
            TransferMockServer::start(fill, TargetName::Development.api_origin().to_owned())?;
        let tmp = TempDirGuard::new(name)?;
        let data_dir = tmp.path().join("data");
        let dataset_dir = tmp.path().join("v9-genesis");
        fs::create_dir_all(&data_dir)?;
        write_v9_cli_dataset(&dataset_dir)?;
        let mut env = make_transfer_env(Some(data_dir), &server, fill)?;
        let (org_profile_id, self_doc_id) = preseed_bootstrap_docs(&server, &mut env, &tmp)?;
        Ok(Self {
            env,
            dataset_dir,
            org_profile_id,
            self_doc_id,
            _tmp: tmp,
            server,
        })
    }

    /// Runs `command` on the v9 dataset, and returns its standard output.
    pub(crate) fn run(&mut self, command: &str, flags: &[&str]) -> Result<String, CliError> {
        run_on_dataset(&mut self.env, command, flags, &self.dataset_dir)
    }

    /// The store that the commands of this account keep on disk.
    pub(crate) fn open_store(&self) -> Result<NativeAccountStore, CliError> {
        let global = GlobalOptions {
            target: TargetName::Development,
            ..GlobalOptions::default()
        };
        let cred = resolve_credential(&self.env, &global, &mut MockIo::new())?;
        open_account_store(&self.env, &global, &cred)
    }
}

fn run_on_dataset(
    env: &mut CliEnv<MemoryKeychain, LoopbackHttpFactory>,
    command: &str,
    flags: &[&str],
    dataset_dir: &Path,
) -> Result<String, CliError> {
    let dataset_arg = dataset_dir.to_string_lossy();
    let mut args = vec![command, "--env", "development"];
    args.extend(flags);
    args.extend(["--dataset-dir", &dataset_arg]);
    let mut io = MockIo::new();
    run_cli(&argv(&args), env, &mut io)?;
    Ok(io.stdout_str())
}

fn preseed_bootstrap_docs(
    server: &TransferMockServer,
    env: &mut CliEnv<MemoryKeychain, LoopbackHttpFactory>,
    tmp: &TempDirGuard,
) -> Result<(String, String), CliError> {
    let bootstrap_dir = tmp.path().join("bootstrap");
    write_minimal_bootstrap_dataset(&bootstrap_dir)?;
    let _ = run_on_dataset(env, "seed", &["--ephemeral"], &bootstrap_dir)?;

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
        let st = server.lock()?;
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
    let st = server.lock()?;
    assert_eq!(st.docs.get(doc_id).map(|d| d.updates.len()), Some(expected));
    Ok(())
}

#[test]
fn mock_http_seed_v9_renames_org_links_primary_merges_self_contact_and_verifies()
-> Result<(), CliError> {
    let mut bench = V9Bench::start(0x73, "seed-v9-cli-e2e")?;

    // First `tearleads seed`: merges self-contact, renames org-profile, creates Trash +
    // Family, links Rosa into Family, sets primaryDocumentId.
    let out1 = bench.run("seed", &["--ephemeral"])?;
    assert!(
        out1.contains("Applied v9 enhancements: 1 document link, 1 primary document."),
        "expected v9 summary in stdout: {out1}"
    );
    assert_doc_updates(&bench.server, &bench.org_profile_id, 2)?;
    assert_doc_updates(&bench.server, &bench.self_doc_id, 2)?;

    // Second `tearleads seed` is idempotent: no new org-profile or self-contact updates.
    let out2 = bench.run("seed", &["--ephemeral"])?;
    assert!(
        !out2.contains("Applied v9 enhancements:"),
        "expected 0 new v9 mutations on rerun: {out2}"
    );
    assert_doc_updates(&bench.server, &bench.org_profile_id, 2)?;
    assert_doc_updates(&bench.server, &bench.self_doc_id, 2)?;

    // `verify-seed` verifies the merged owner self-contact, root docs, todo_list, and Trash.
    let verify_out = bench.run("verify-seed", &[])?;
    assert!(
        verify_out.contains("Verified 5 documents, 0 attachments and 0 plaintext bytes."),
        "unexpected verify-seed output: {verify_out}"
    );
    Ok(())
}

fn inject_write_sync_failure(server: &TransferMockServer, doc_id: &str) -> Result<(), CliError> {
    let mut st = server.lock()?;
    let _ = st.fail_next_write_sync.insert(doc_id.to_owned(), 1);
    Ok(())
}

#[test]
fn mock_http_seed_v9_retries_failed_pushes_on_persistent_store_and_preserves_lsn()
-> Result<(), CliError> {
    let mut bench = V9Bench::start(0x74, "seed-v9-cli-retry")?;
    inject_write_sync_failure(&bench.server, &bench.self_doc_id)?;
    inject_write_sync_failure(&bench.server, &bench.org_profile_id)?;

    // Persistent store (no `--ephemeral`): run 1 fails pushing merged owner self-contact.
    assert!(bench.run("seed", &[]).is_err());
    assert_doc_updates(&bench.server, &bench.self_doc_id, 1)?;

    // Run 2 retries the queued owner merge (even though seedTag is already in local tail),
    // settles it on the server, then fails on org-profile push.
    assert!(bench.run("seed", &[]).is_err());
    assert_doc_updates(&bench.server, &bench.self_doc_id, 2)?;
    assert_doc_updates(&bench.server, &bench.org_profile_id, 1)?;

    // Family container was already created on Run 2; inject 500 on its `primaryDocumentId` push.
    let family_meta_id = {
        let st = bench.server.lock()?;
        st.containers
            .values()
            .find(|c| c.id != CTR_ROOT && c.system_slot.is_none())
            .map(|c| c.meta_doc_id.clone())
            .ok_or_else(|| CliError::Runtime("expected Family container after Run 2".to_owned()))?
    };
    inject_write_sync_failure(&bench.server, &family_meta_id)?;

    // Run 3 settles queued org-profile rename, then fails on Family primaryDocumentId push.
    assert!(bench.run("seed", &[]).is_err());
    assert_doc_updates(&bench.server, &bench.org_profile_id, 2)?;

    // Run 4 settles queued Family primaryDocumentId update on the same persistent store.
    let _ = bench.run("seed", &[])?;
    {
        let st = bench.server.lock()?;
        assert_eq!(
            st.meta_docs.get(&family_meta_id).map(|d| d.updates.len()),
            Some(2),
            "expected Family metadata primaryDocumentId update settled on server after retry"
        );
    }
    assert_doc_updates(&bench.server, &bench.self_doc_id, 2)?;

    // Confirm persistent SQLite retained `last_commit_lsn` and `committed_version` on self-contact.
    let mut store = bench.open_store()?;
    let row = find_document_by_server_id(store.db_mut(), "documents", &bench.self_doc_id)?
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
