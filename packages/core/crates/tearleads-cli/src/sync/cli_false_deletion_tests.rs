//! A note that an earlier build recorded as deleted, because a server had made up
//! the proof in an organization of its own, and what `tearleads backup` does with it
//! on a store that it keeps between runs.

use std::fs;
use std::path::PathBuf;

use tearleads_client::ports::{SqlQuery, SqlRow, SqlValue, StoragePort};
use tearleads_client::repos::RepoError;
use tearleads_client::repos::checkpoints::{
    AccessManifestCheckpoint, DocumentPurgeCheckpoint, advance_access_manifest_checkpoint,
    get_document_purge_checkpoint, record_document_purge_checkpoint,
};
use tearleads_client::repos::documents::{
    delete_document_local_records, delete_document_projection, replace_document_container_links,
};
use tearleads_client::repos::watermarks::list_owed_document_lane_containers;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::keychain::MemoryKeychain;
use tearleads_host::targets::TargetName;

use crate::cli_online_sync_tests::make_loopback_env;
use crate::error::CliError;
use crate::io_ctx::CliEnv;
use crate::online_sync_keys::DOCUMENTS_APP_KIND;
use crate::online_sync_mock_crypto::{CryptoFixture, DOC_NOTE, NOW, ORG_PERSONAL, ORG_TEAM};
use crate::online_sync_mock_policy::self_founded_org_policy_response;
use crate::online_sync_mock_server::OnlineSyncMockServer;
use crate::runner::run_cli;
use crate::test_support::{
    LoopbackHttpFactory, MockIo, TempDirGuard, TestIdentity, argv, make_identity,
};

const FOREIGN_ORG: &str = "org-foreign";

/// A head of the note in `organization_id`, which is not its own.
fn foreign_head(organization_id: &str) -> AccessManifestCheckpoint {
    AccessManifestCheckpoint {
        object_kind: "document".to_owned(),
        organization_id: organization_id.to_owned(),
        object_id: DOC_NOTE.to_owned(),
        epoch: 1,
        manifest_hash: "f".repeat(64),
        updated_at: NOW.to_owned(),
    }
}

/// An account whose store was filled by one backup.
struct Account {
    fill: u8,
    tmp: TempDirGuard,
    data_dir: PathBuf,
    id: TestIdentity,
    server: OnlineSyncMockServer,
    env: CliEnv<MemoryKeychain, LoopbackHttpFactory>,
}

impl Account {
    fn backed_up(fill: u8, tag: &str) -> Result<Self, CliError> {
        let origin = TargetName::Development.api_origin().to_owned();
        let server = OnlineSyncMockServer::start(fill, origin)?;
        let tmp = TempDirGuard::new(tag)?;
        let data_dir = tmp.path().join("data");
        fs::create_dir_all(&data_dir)?;
        let (env, _) = make_loopback_env(Some(data_dir.clone()), &server, fill)?;
        let mut account = Self {
            fill,
            tmp,
            data_dir,
            id: make_identity(fill)?,
            server,
            env,
        };
        let _ = account.backup("first.tbu")?;
        assert!(account.has_note()?);
        Ok(account)
    }

    fn backup(&mut self, file: &str) -> Result<String, CliError> {
        self.backup_with(file, &[])
    }

    fn backup_with(&mut self, file: &str, options: &[&str]) -> Result<String, CliError> {
        let archive = self.tmp.path().join(file).to_string_lossy().into_owned();
        let mut args = vec!["backup", &archive, "--env", "development", "--no-password"];
        args.extend(options);
        let mut io = MockIo::new();
        run_cli(&argv(&args), &mut self.env, &mut io)?;
        Ok(io.stdout_str())
    }

    fn open_store(&self) -> Result<NativeAccountStore, CliError> {
        Ok(NativeAccountStore::open_persistent(
            &self.data_dir,
            TargetName::Development,
            &self.id.fingerprint,
            &self.id.secret_key,
            1_775_044_800_000,
        )?)
    }

    /// What an earlier build did with a proof from `FOREIGN_ORG`.
    fn record_false_deletion(&self) -> Result<(), CliError> {
        self.plant_head(FOREIGN_ORG)?;
        let head = foreign_head(FOREIGN_ORG);
        let deletion = DocumentPurgeCheckpoint {
            purge_event_hash: "e".repeat(64),
            document_id: head.object_id,
            document_manifest_hash: head.manifest_hash,
            organization_id: head.organization_id,
            updated_at: head.updated_at,
        };
        let mut store = self.open_store()?;
        let db = store.db_mut();
        let _ = record_document_purge_checkpoint(db, &deletion)?;
        replace_document_container_links(db, DOC_NOTE, &[], NOW)?;
        let _ = delete_document_local_records(db, DOCUMENTS_APP_KIND, DOC_NOTE)?;
        delete_document_projection(db, DOC_NOTE)?;
        store.close_now();
        assert!(!self.has_note()?);
        Ok(())
    }

    fn plant_head(&self, organization_id: &str) -> Result<(), CliError> {
        let mut store = self.open_store()?;
        let head = foreign_head(organization_id);
        let _ = advance_access_manifest_checkpoint(store.db_mut(), &head)?;
        store.close_now();
        Ok(())
    }

    /// The server answers who founded the user's organization: the user.
    fn serve_own_policy(&self) -> Result<(), CliError> {
        let fx = CryptoFixture::from_entropy(self.fill)?;
        let mut store = self.open_store()?;
        let api = TargetName::Development.api_origin();
        let policy = self_founded_org_policy_response(&mut store, self.fill, &fx, api)?;
        store.close_now();
        let mut policies = self
            .server
            .counters
            .policies
            .lock()
            .map_err(|err| CliError::Runtime(err.to_string()))?;
        let _ = policies.insert(ORG_PERSONAL.to_owned(), policy);
        drop(policies);
        Ok(())
    }

    fn has_note(&self) -> Result<bool, CliError> {
        Ok(self.note_rows()? == [DOC_NOTE])
    }

    /// The local ids of everything that is stored as the note.
    fn note_rows(&self) -> Result<Vec<String>, CliError> {
        let mut store = self.open_store()?;
        let found = store.db_mut().exec(&SqlQuery {
            sql: r#"SELECT local_id FROM "documents" WHERE document_id = ?1"#.to_owned(),
            bindings: vec![SqlValue::Text(DOC_NOTE.to_owned())],
        });
        store.close_now();
        let rows = found.map_err(RepoError::Storage)?.rows;
        let local_id = |row: &SqlRow| match row.columns.get("local_id") {
            Some(SqlValue::Text(id)) => Some(id.clone()),
            _ => None,
        };
        Ok(rows.iter().filter_map(local_id).collect())
    }

    fn is_recorded_as_deleted(&self) -> Result<bool, CliError> {
        let mut store = self.open_store()?;
        let record = get_document_purge_checkpoint(store.db_mut(), DOC_NOTE)?;
        store.close_now();
        Ok(record.is_some())
    }
}

#[test]
fn a_backup_holds_a_note_again_that_was_falsely_recorded_as_deleted() -> Result<(), CliError> {
    let mut account = Account::backed_up(0x5C, "false-deletion")?;
    account.record_false_deletion()?;
    account.serve_own_policy()?;

    let out = account.backup("second.tbu")?;

    assert!(!account.is_recorded_as_deleted()?, "stdout: {out}");
    assert!(account.has_note()?, "the note is missing; stdout: {out}");
    let mut io = MockIo::new();
    run_cli(
        &argv(&[
            "fs",
            "cat",
            "/My Vault/Projects/Roadmap.md",
            "--env",
            "development",
        ]),
        &mut account.env,
        &mut io,
    )?;
    assert_eq!(io.stdout, b"Roadmap\n\nSynced online body\n");
    let mut store = account.open_store()?;
    let owed = list_owed_document_lane_containers(store.db_mut())?;
    store.close_now();
    assert!(owed.is_empty(), "folders were not listed anew: {owed:?}");
    Ok(())
}

#[test]
fn a_backup_leaves_a_doubtful_deletion_alone_until_somebody_tells_who_founded_it()
-> Result<(), CliError> {
    let mut account = Account::backed_up(0x5D, "doubtful-deletion")?;
    account.record_false_deletion()?;

    let out = account.backup("second.tbu")?;

    assert!(out.contains("Wrote "), "stdout: {out}");
    assert!(account.is_recorded_as_deleted()?);
    assert!(!account.has_note()?);
    Ok(())
}

#[test]
fn a_backup_of_one_organization_does_not_ask_about_the_others() -> Result<(), CliError> {
    let mut account = Account::backed_up(0x5E, "deletion-elsewhere")?;
    account.record_false_deletion()?;
    account.serve_own_policy()?;

    let _ = account.backup_with("team.tbu", &["--org", ORG_TEAM])?;

    assert!(account.is_recorded_as_deleted()?);
    Ok(())
}

#[test]
fn a_note_that_is_taken_back_is_not_looked_into_for_another_organization() -> Result<(), CliError> {
    let mut account = Account::backed_up(0x5F, "deletion-twice")?;
    account.plant_head(ORG_TEAM)?;
    account.record_false_deletion()?;
    account.serve_own_policy()?;

    let out = account.backup("second.tbu")?;

    assert!(!account.is_recorded_as_deleted()?, "stdout: {out}");
    assert_eq!(account.note_rows()?, [DOC_NOTE]);
    Ok(())
}
