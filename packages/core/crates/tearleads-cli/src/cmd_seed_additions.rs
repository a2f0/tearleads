//! Collaborative member note/file addition replay for `tearleads seed --roster`.

use std::collections::BTreeMap;

use loro::PeerID;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::repos::containers::get_container;
use tearleads_client::repos::documents::{
    DocumentSyncFailure, get_document, list_document_container_links,
};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::derive_peer_id;
use tearleads_engine::crdt::document_shape::{
    list_document_rows, read_document_text, read_raw_structured_fields,
};
use tearleads_engine::seed::deterministic::{
    derive_member_recovery_key, derive_stable_document_id, seed_folder_id, seed_local_id,
};
use tearleads_engine::seed::documents::{
    ContinuityFolder, append_note_addition, pending_file_addition,
};
use tearleads_engine::seed::spec::SeedFileAddition;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::clock_rng::NativeClock;
use tearleads_host::targets::TargetName;

use crate::cmd_seed_additions_doc::{apply_one_member_task, refresh_owner_collaborative_docs};
use crate::error::CliError;
use crate::io_ctx::{CliIo, DerivedIdentity, HttpPortFactory, derive_identity_from_phrase};
use crate::online_sync_keys::{CliSyncSession, DOCUMENTS_APP_KIND};
use crate::online_sync_orgs::sync_principal_and_unwrap;
use crate::seed_registrar::with_factory_session;
use crate::trace::Tracer;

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
        local_id: String,
        document_id: String,
        text: String,
    },
    File {
        local_id: String,
        document_id: String,
        addition: SeedFileAddition,
        later: Vec<SeedFileAddition>,
        addition_idx: usize,
    },
}

/// Applies any missing collaborative member note/file additions on shared
/// Continuity folders, signing in once per author with an ephemeral store.
#[allow(clippy::too_many_arguments)]
pub(crate) fn apply_online_member_additions<
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
    F: HttpPortFactory,
    I: CliIo,
>(
    store: &mut NativeAccountStore,
    owner_client: &mut SyncHttpClient<'_, H, K>,
    owner_rng: &mut R,
    owner_sync: &mut CliSyncSession,
    own_peer_id: PeerID,
    http_factory: &F,
    scope: &MemberAdditionsScope<'_>,
    folders: &[ContinuityFolder],
    now_iso: &str,
    tracer: &Tracer,
    io: &mut I,
) -> Result<MemberAdditionsReport, CliError> {
    let mut targets: BTreeMap<String, (String, String)> = BTreeMap::new();
    collect_collaborative_doc_targets(
        store.db_mut(),
        scope.owner_root_id,
        scope.owner_root_id,
        scope.owner_signing_sk,
        scope.dataset_sha256,
        folders,
        &mut targets,
    )?;
    if !targets.is_empty() {
        tracer.event(&format!(
            "refreshing {} collaborative document(s)",
            targets.len()
        ));
    }
    refresh_owner_collaborative_docs(
        store,
        owner_client,
        owner_rng,
        owner_sync,
        &targets,
        now_iso,
        tracer,
    )?;

    let mut tasks_by_author: BTreeMap<String, Vec<PendingMemberTask>> = BTreeMap::new();
    let mut moved_docs = 0_usize;
    collect_pending_additions(
        store.db_mut(),
        own_peer_id,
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
    let total_authors = tasks_by_author.len();
    for (idx, (author_contact_id, tasks)) in tasks_by_author.into_iter().enumerate() {
        tracer.event(&format!(
            "applying member additions for {author_contact_id} ({}/{total_authors}, {} task(s))",
            idx + 1,
            tasks.len()
        ));
        let recovery_key = derive_member_recovery_key(scope.owner_signing_sk, &author_contact_id)?;
        let derived = derive_identity_from_phrase(&recovery_key)?;
        let (notes_done, files_done) =
            run_member_tasks(http_factory, scope, &derived, &tasks, tracer, io)?;
        report.note_additions += notes_done;
        report.file_edits += files_done;
    }
    Ok(report)
}

fn collect_collaborative_doc_targets<S: StoragePort + ?Sized>(
    owner_db: &mut S,
    owner_root_id: &str,
    parent_id: &str,
    owner_signing_sk: &[u8],
    dataset_sha256: &str,
    folders: &[ContinuityFolder],
    out: &mut BTreeMap<String, (String, String)>,
) -> Result<(), CliError> {
    for folder in folders {
        let folder_id = seed_folder_id(owner_signing_sk, parent_id, &folder.name)?;
        if !folder_is_in_expected_parent(owner_db, &folder_id, parent_id)? {
            continue;
        }
        let doc_keys = folder
            .notes
            .iter()
            .filter(|n| !n.additions.is_empty())
            .map(|n| n.document.key.as_str())
            .chain(
                folder
                    .files
                    .iter()
                    .filter(|f| !f.additions.is_empty())
                    .map(|f| f.document.key.as_str()),
            );
        for key in doc_keys {
            let local_id = seed_local_id(owner_signing_sk, owner_root_id, dataset_sha256, key)?;
            let Some(doc_row) = get_document(owner_db, DOCUMENTS_APP_KIND, &local_id)? else {
                continue;
            };
            if matches!(
                doc_row.sync_failure,
                DocumentSyncFailure::RemotelyPurged { .. }
            ) {
                continue;
            }
            let doc_id = derive_stable_document_id(&local_id);
            let _ = out.insert(doc_id, (folder_id.clone(), local_id));
        }
        collect_collaborative_doc_targets(
            owner_db,
            owner_root_id,
            &folder_id,
            owner_signing_sk,
            dataset_sha256,
            &folder.folders,
            out,
        )?;
    }
    Ok(())
}

fn folder_is_in_expected_parent<S: StoragePort + ?Sized>(
    owner_db: &mut S,
    folder_id: &str,
    expected_parent_id: &str,
) -> Result<bool, CliError> {
    let Some(folder_row) = get_container(owner_db, folder_id)? else {
        return Ok(false);
    };
    Ok(folder_row.parent_id.as_deref() == Some(expected_parent_id))
}

#[allow(clippy::too_many_arguments)]
pub(crate) fn collect_pending_additions<S: StoragePort + ?Sized>(
    owner_db: &mut S,
    own_peer_id: PeerID,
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
        if !folder_is_in_expected_parent(owner_db, &folder_id, parent_id)? {
            continue;
        }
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
            let Some(doc) = load_owner_doc_in_folder(
                owner_db,
                own_peer_id,
                &local_id,
                &doc_id,
                &folder_id,
                moved_docs,
            )?
            else {
                continue;
            };
            let current_text = read_document_text(&doc);
            for add in &note.additions {
                if append_note_addition(&current_text, &add.text).is_some() {
                    out.entry(add.author.clone())
                        .or_default()
                        .push(PendingMemberTask::Note {
                            local_id: local_id.clone(),
                            document_id: doc_id.clone(),
                            text: add.text.clone(),
                        });
                }
            }
        }
        collect_folder_file_additions(
            owner_db,
            own_peer_id,
            owner_root_id,
            &folder_id,
            owner_signing_sk,
            dataset_sha256,
            &folder.files,
            out,
            moved_docs,
        )?;
        collect_pending_additions(
            owner_db,
            own_peer_id,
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

#[allow(clippy::too_many_arguments)]
fn collect_folder_file_additions<S: StoragePort + ?Sized>(
    owner_db: &mut S,
    own_peer_id: PeerID,
    owner_root_id: &str,
    folder_id: &str,
    owner_signing_sk: &[u8],
    dataset_sha256: &str,
    files: &[tearleads_engine::seed::documents::ContinuityFolderFile],
    out: &mut BTreeMap<String, Vec<PendingMemberTask>>,
    moved_docs: &mut usize,
) -> Result<(), CliError> {
    for file in files {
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
        let Some(doc) = load_owner_doc_in_folder(
            owner_db,
            own_peer_id,
            &local_id,
            &doc_id,
            folder_id,
            moved_docs,
        )?
        else {
            continue;
        };
        let fields: tearleads_core::canonical::StringMap<String> = read_raw_structured_fields(&doc)
            .into_iter()
            .filter_map(|(k, v)| match v {
                tearleads_client::projectors::RawFieldValue::String(s) => Some((k, s)),
                _ => None,
            })
            .collect();
        let rows: Vec<tearleads_core::canonical::StringMap<String>> = list_document_rows(&doc)
            .into_iter()
            .map(|r| r.fields)
            .collect();
        for (idx, add) in file.additions.iter().enumerate() {
            let later = file.additions.get(idx + 1..).unwrap_or(&[]);
            if pending_file_addition(&fields, &rows, add, later).is_some() {
                out.entry(add.author.clone())
                    .or_default()
                    .push(PendingMemberTask::File {
                        local_id: local_id.clone(),
                        document_id: doc_id.clone(),
                        addition: add.clone(),
                        later: later.to_vec(),
                        addition_idx: idx,
                    });
            }
        }
    }
    Ok(())
}

fn load_owner_doc_in_folder<S: StoragePort + ?Sized>(
    owner_db: &mut S,
    own_peer_id: PeerID,
    local_id: &str,
    doc_id: &str,
    folder_id: &str,
    moved_docs: &mut usize,
) -> Result<Option<loro::LoroDoc>, CliError> {
    let Some(doc_row) = get_document(owner_db, DOCUMENTS_APP_KIND, local_id)? else {
        return Ok(None);
    };
    if matches!(
        doc_row.sync_failure,
        DocumentSyncFailure::RemotelyPurged { .. }
    ) {
        return Ok(None);
    }
    let links = list_document_container_links(owner_db, doc_id)?;
    if !links.iter().any(|id| id == folder_id) {
        *moved_docs += 1;
        return Ok(None);
    }
    let recon =
        reconstruct_document_from_storage(owner_db, DOCUMENTS_APP_KIND, local_id, own_peer_id)?;
    Ok(Some(recon.doc))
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
                let mut peer_seed = [0_u8; 32];
                rng.fill_bytes(&mut peer_seed)
                    .map_err(|e| CliError::Runtime(e.to_string()))?;
                let member_peer_id = derive_peer_id(&peer_seed);
                let mut session = CliSyncSession::bootstrap(
                    store.db_mut(),
                    client,
                    &crypto,
                    derived,
                    &auth.session.user_id,
                    scope.owner_org_id,
                    member_peer_id,
                    &now_iso,
                )?;
                let _ = session.resolve_signer_key(
                    store.db_mut(),
                    client,
                    scope.owner_org_id,
                    scope.owner_user_id,
                    &format!("signing-key:{}", scope.owner_signing_fp),
                    scope.owner_signing_fp,
                    &now_iso,
                )?;
                sync_principal_and_unwrap(
                    &mut session,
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
                        &mut session,
                        &mut store,
                        client,
                        crypto,
                        rng,
                        &auth.session.user_id,
                        derived,
                        task,
                        &now_iso,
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
