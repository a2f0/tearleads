//! Collaborative member note/file addition replay for `tearleads seed --roster`.

use std::collections::BTreeMap;

use tearleads_client::ports::{ClockPort, StoragePort};
use tearleads_client::repos::documents::{get_document, list_document_container_links};
use tearleads_client::repos::history::get_history_checkpoint;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::document_shape::{
    list_document_rows, read_document_text, read_raw_structured_fields,
};
use tearleads_engine::crdt::{decode_base64, import_snapshot};
use tearleads_engine::seed::deterministic::{
    derive_member_recovery_key, derive_stable_document_id, seed_folder_id, seed_local_id,
};
use tearleads_engine::seed::documents::{
    ContinuityFolder, append_note_addition, pending_file_addition,
};
use tearleads_engine::seed::spec::SeedFileAddition;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::NativeClock;
use tearleads_host::targets::TargetName;

use crate::cmd_seed_additions_doc::apply_one_member_task;
use crate::error::CliError;
use crate::io_ctx::{CliIo, DerivedIdentity, HttpPortFactory, derive_identity_from_phrase};
use crate::online_sync_keys::SyncKeyContext;
use crate::online_sync_orgs::sync_principal_and_unwrap;
use crate::seed_registrar::with_factory_session;
use crate::trace::Tracer;

const DOCUMENTS_APP_KIND: &str = "documents";

/// Summary of collaborative member additions applied during `seed --roster`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(crate) struct MemberAdditionsReport {
    pub(crate) note_additions: usize,
    pub(crate) file_edits: usize,
    pub(crate) moved_docs: usize,
}

/// Owner identity scope needed for member sessions to verify shared folder policies.
pub(crate) struct MemberAdditionsScope<'a> {
    pub(crate) target: TargetName,
    pub(crate) api_origin: &'a str,
    pub(crate) owner_user_id: &'a str,
    pub(crate) owner_signing_fp: &'a str,
    pub(crate) owner_org_id: &'a str,
    pub(crate) owner_root_id: &'a str,
    pub(crate) owner_signing_sk: &'a [u8],
    pub(crate) dataset_sha256: &'a str,
}

pub(crate) enum PendingMemberTask {
    Note {
        folder_id: String,
        local_id: String,
        document_id: String,
        text: String,
    },
    File {
        folder_id: String,
        local_id: String,
        document_id: String,
        addition: SeedFileAddition,
        later: Vec<SeedFileAddition>,
        addition_idx: usize,
    },
}

/// Applies any missing collaborative member note/file additions on shared
/// Continuity folders, signing in once per author with an ephemeral store.
pub(crate) fn apply_online_member_additions<F: HttpPortFactory, I: CliIo>(
    owner_db: &mut impl StoragePort,
    http_factory: &F,
    scope: &MemberAdditionsScope<'_>,
    folders: &[ContinuityFolder],
    tracer: &Tracer,
    io: &mut I,
) -> Result<MemberAdditionsReport, CliError> {
    let mut tasks_by_author: BTreeMap<String, Vec<PendingMemberTask>> = BTreeMap::new();
    let mut moved_docs = 0_usize;
    collect_pending_additions(
        owner_db,
        scope.owner_root_id,
        scope.owner_root_id,
        scope.owner_signing_sk,
        scope.dataset_sha256,
        folders,
        &mut tasks_by_author,
        &mut moved_docs,
    )?;
    if tasks_by_author.is_empty() {
        return Ok(MemberAdditionsReport {
            note_additions: 0,
            file_edits: 0,
            moved_docs,
        });
    }

    let mut report = MemberAdditionsReport {
        note_additions: 0,
        file_edits: 0,
        moved_docs,
    };
    for (author_contact_id, tasks) in tasks_by_author {
        let recovery_key = derive_member_recovery_key(scope.owner_signing_sk, &author_contact_id)?;
        let derived = derive_identity_from_phrase(&recovery_key)?;
        let (notes_done, files_done) =
            run_member_tasks(http_factory, scope, &derived, &tasks, tracer, io)?;
        report.note_additions += notes_done;
        report.file_edits += files_done;
    }
    Ok(report)
}

#[allow(clippy::too_many_arguments)]
fn collect_pending_additions<S: StoragePort + ?Sized>(
    owner_db: &mut S,
    owner_root_id: &str,
    parent_id: &str,
    owner_signing_sk: &[u8],
    dataset_sha256: &str,
    folders: &[ContinuityFolder],
    out: &mut BTreeMap<String, Vec<PendingMemberTask>>,
    moved_docs: &mut usize,
) -> Result<(), CliError> {
    for folder in folders {
        let folder_id = seed_folder_id(owner_signing_sk, parent_id, &folder.name)?;
        for note in &folder.notes {
            if note.additions.is_empty() {
                continue;
            }
            let local_id = seed_local_id(
                owner_signing_sk,
                owner_root_id,
                dataset_sha256,
                &note.document.key,
            )?;
            let doc_id = derive_stable_document_id(&local_id);
            let Some(doc) =
                load_owner_doc_in_folder(owner_db, &local_id, &doc_id, &folder_id, moved_docs)?
            else {
                continue;
            };
            let current_text = read_document_text(&doc);
            for add in &note.additions {
                if append_note_addition(&current_text, &add.text).is_some() {
                    out.entry(add.author.clone())
                        .or_default()
                        .push(PendingMemberTask::Note {
                            folder_id: folder_id.clone(),
                            local_id: local_id.clone(),
                            document_id: doc_id.clone(),
                            text: add.text.clone(),
                        });
                }
            }
        }
        for file in &folder.files {
            if file.additions.is_empty() {
                continue;
            }
            let local_id = seed_local_id(
                owner_signing_sk,
                owner_root_id,
                dataset_sha256,
                &file.document.key,
            )?;
            let doc_id = derive_stable_document_id(&local_id);
            let Some(doc) =
                load_owner_doc_in_folder(owner_db, &local_id, &doc_id, &folder_id, moved_docs)?
            else {
                continue;
            };
            let fields: BTreeMap<String, String> = read_raw_structured_fields(&doc)
                .into_iter()
                .filter_map(|(k, v)| match v {
                    tearleads_client::projectors::RawFieldValue::String(s) => Some((k, s)),
                    _ => None,
                })
                .collect();
            let rows: Vec<BTreeMap<String, String>> = list_document_rows(&doc)
                .into_iter()
                .map(|r| r.fields)
                .collect();
            for (idx, add) in file.additions.iter().enumerate() {
                let later = file.additions.get(idx + 1..).unwrap_or(&[]);
                if pending_file_addition(&fields, &rows, add, later).is_some() {
                    out.entry(add.author.clone())
                        .or_default()
                        .push(PendingMemberTask::File {
                            folder_id: folder_id.clone(),
                            local_id: local_id.clone(),
                            document_id: doc_id.clone(),
                            addition: add.clone(),
                            later: later.to_vec(),
                            addition_idx: idx,
                        });
                }
            }
        }
        collect_pending_additions(
            owner_db,
            owner_root_id,
            &folder_id,
            owner_signing_sk,
            dataset_sha256,
            &folder.folders,
            out,
            moved_docs,
        )?;
    }
    Ok(())
}

fn load_owner_doc_in_folder<S: StoragePort + ?Sized>(
    owner_db: &mut S,
    local_id: &str,
    doc_id: &str,
    folder_id: &str,
    moved_docs: &mut usize,
) -> Result<Option<loro::LoroDoc>, CliError> {
    if get_document(owner_db, DOCUMENTS_APP_KIND, local_id)?.is_none() {
        return Ok(None);
    }
    let links = list_document_container_links(owner_db, doc_id)?;
    if !links.iter().any(|id| id == folder_id) {
        *moved_docs += 1;
        return Ok(None);
    }
    let Some(cp) = get_history_checkpoint(owner_db, DOCUMENTS_APP_KIND, local_id)? else {
        return Ok(None);
    };
    let doc = loro::LoroDoc::new();
    import_snapshot(
        &doc,
        &decode_base64(&cp.snapshot).map_err(|e| CliError::Runtime(e.to_string()))?,
    )
    .map_err(|e| CliError::Runtime(e.to_string()))?;
    Ok(Some(doc))
}

fn run_member_tasks<F: HttpPortFactory, I: CliIo>(
    http_factory: &F,
    scope: &MemberAdditionsScope<'_>,
    derived: &DerivedIdentity,
    tasks: &[PendingMemberTask],
    tracer: &Tracer,
    io: &mut I,
) -> Result<(usize, usize), CliError> {
    let clock = NativeClock;
    let now_ms = i64::try_from(clock.now_ms()).unwrap_or(i64::MAX);
    let now_iso = clock.now_iso();
    with_factory_session(
        http_factory,
        scope.api_origin,
        derived,
        None,
        tracer,
        io,
        |client, auth, rng, _io| {
            let crypto = PureRustBulkCrypto;
            let mut store = NativeAccountStore::open_ephemeral(
                scope.target,
                &derived.signing_fingerprint,
                now_ms,
            )?;
            let res = (|| -> Result<(usize, usize), CliError> {
                let mut keys = SyncKeyContext::bootstrap(
                    store.db_mut(),
                    client,
                    &crypto,
                    derived,
                    &auth.session.user_id,
                    &now_iso,
                )?;
                let _ = keys.resolve_signer_key(
                    store.db_mut(),
                    client,
                    scope.owner_user_id,
                    &format!("signing-key:{}", scope.owner_signing_fp),
                    scope.owner_signing_fp,
                    &now_iso,
                )?;
                sync_principal_and_unwrap(
                    &mut keys,
                    store.db_mut(),
                    client,
                    scope.owner_org_id,
                    "organization",
                    scope.owner_org_id,
                    &now_iso,
                )?;
                let mut notes_done = 0_usize;
                let mut files_done = 0_usize;
                for task in tasks {
                    let applied = apply_one_member_task(
                        &mut keys,
                        &mut store,
                        client,
                        crypto,
                        rng,
                        scope.owner_org_id,
                        &auth.session.user_id,
                        derived,
                        task,
                        &now_iso,
                        tracer,
                    )?;
                    if applied {
                        match task {
                            PendingMemberTask::Note { .. } => notes_done += 1,
                            PendingMemberTask::File { .. } => files_done += 1,
                        }
                    }
                }
                Ok((notes_done, files_done))
            })();
            store.close_now();
            res
        },
    )
}
