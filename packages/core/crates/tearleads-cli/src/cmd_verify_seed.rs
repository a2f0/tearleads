//! Continuity seed verification command (`tearleads verify-seed [--dataset-dir <dir>]`).

use std::collections::BTreeMap;
use std::path::Path;

use tearleads_client::ports::{ClockPort, HttpPort, RngPort};
use tearleads_client::repos::documents::find_document_by_server_id;
use tearleads_core::canonical::{StringMap, StringSet};
use tearleads_core::identity::user_identity_bundle_fingerprint;
use tearleads_core::keying::base64::encode_canonical_base64;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::seed::SeedError;
use tearleads_engine::seed::deterministic::{
    derive_contacts_system_slot_v1, derive_contacts_system_slot_v2, derive_member_recovery_key,
    derive_organization_trash_system_slot, derive_stable_document_id, seed_local_id,
};
use tearleads_engine::seed::documents::{
    SELF_CONTACT_LOCAL_ID_PREFIX, SeedDocument, continuity_documents, owner_seed_document,
    resolve_seed_document_for_account, trash_seed_documents,
};
use tearleads_engine::seed::spec::{LoadedContinuityAssets, load_continuity_assets};
use tearleads_engine::sync::containers::crawl_container_document_lane;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::{DocumentSyncPassOutcome, SyncError};
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::keychain::KeychainBackend;

use crate::args::GlobalOptions;
use crate::cmd_verify_seed_content::{
    PulledFixtureVerification, check_projection_placement, verify_pulled_fixture_content,
};
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, derive_identity_from_phrase, printable, resolve_api_origin,
    resolve_credential, with_authenticated_session,
};
use crate::seed_assets::FsSeedAssetSource;
use crate::sync_transfer::{
    PersonalAccountContext, ResolvePersonalAccountParams, resolve_personal_account,
};
use crate::trace::Tracer;

pub(crate) const DOCUMENTS_APP_KIND: &str = "documents";

pub(crate) struct ExpectedFixture {
    pub(crate) local_id: String,
    pub(crate) expected_folder: String,
    pub(crate) document: SeedDocument,
}

struct VerifySummary {
    documents: usize,
    attachments: usize,
    bytes: u64,
}

pub(crate) struct VerifyRun<'a> {
    pub(crate) store: &'a mut NativeAccountStore,
    pub(crate) account: &'a mut PersonalAccountContext,
    pub(crate) asset_source: &'a mut FsSeedAssetSource,
    pub(crate) assets: &'a LoadedContinuityAssets,
    pub(crate) now_iso: &'a str,
}

/// `tearleads verify-seed [--dataset-dir <dir>]`.
///
/// Opens an empty ephemeral store, discovers all pinned Continuity documents
/// from the API, verifies creator, placement, Loro roots, text/fields/rows,
/// `seedTag`, projector validity, attachment bindings, and every plaintext byte.
///
/// # Errors
/// Returns [`CliError`] if any expected container, document, field, attachment
/// binding, or plaintext byte is missing or differs.
pub(crate) fn run_verify_seed<K: KeychainBackend, F: HttpPortFactory, I: CliIo>(
    env: &mut CliEnv<K, F>,
    global: &GlobalOptions,
    dataset_dir: Option<&Path>,
    tracer: &Tracer,
    io: &mut I,
) -> Result<(), CliError> {
    let mut asset_source = FsSeedAssetSource::discover(dataset_dir)?;
    let assets = tracer.span("load Continuity dataset", || {
        load_continuity_assets(&mut asset_source).map_err(CliError::from)
    })?;
    let cred = resolve_credential(env, global, io)?;
    let api_origin = resolve_api_origin(env, global).to_owned();
    let expected_uid = cred.saved.as_ref().map(|s| s.user_id.clone());
    let now_ms = i64::try_from(env.clock.now_ms()).unwrap_or(i64::MAX);
    let now_iso = env.clock.now_iso();

    let mut store = NativeAccountStore::open_ephemeral(
        global.target,
        &cred.derived.signing_fingerprint,
        now_ms,
    )?;
    let res = with_authenticated_session(
        env,
        &api_origin,
        &cred.derived,
        expected_uid.as_deref(),
        tracer,
        io,
        |client, auth, rng| {
            let mut account = resolve_personal_account(
                &mut store,
                client,
                rng,
                ResolvePersonalAccountParams::new(
                    auth,
                    &cred.derived,
                    global.org.as_deref(),
                    "verify-seed",
                    &now_iso,
                ),
                tracer,
            )?;
            let mut run = VerifyRun {
                store: &mut store,
                account: &mut account,
                asset_source: &mut asset_source,
                assets: &assets,
                now_iso: &now_iso,
            };
            verify_all_fixtures(&mut run, client, rng, &cred.derived, &api_origin, tracer)
        },
    );
    store.close_now();
    let summary = res?;
    io.write_stdout_line(&printable(&format!(
        "Verified {} documents, {} attachments and {} plaintext bytes.",
        summary.documents, summary.attachments, summary.bytes
    )))?;
    io.write_stdout_line(
        "Scope: verified owner, root, Contacts, and Trash documents (folder icons, links, primary documents, and external shares are not checked by verify-seed).",
    )?;
    Ok(())
}

fn verify_all_fixtures<H: HttpPort + ?Sized, K: ClockPort + ?Sized, R: RngPort + ?Sized>(
    run: &mut VerifyRun<'_>,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    derived: &crate::io_ctx::DerivedIdentity,
    api_origin: &str,
    tracer: &Tracer,
) -> Result<VerifySummary, CliError> {
    let signing_sk = &derived.keys.signing_secret_key;
    let contacts_id = find_contacts_container(run.account, signing_sk)?;
    let trash_docs = trash_seed_documents(&run.assets.spec)?;
    let trash_id = if trash_docs.is_empty() {
        None
    } else {
        Some(find_trash_container(run.account)?)
    };
    let member_user_ids =
        resolve_admitted_member_user_ids(run.account, run.assets, derived, api_origin)?;
    let mut expected = build_expected_fixtures(
        run.assets,
        derived,
        &run.account.author.signer_user_id,
        &member_user_ids,
        &run.account.root_id,
        &contacts_id,
        trash_id.as_deref(),
    )?;
    let total_documents = expected.len();
    let mut verified_attachments = 0_usize;
    let mut verified_bytes = 0_u64;

    let mut discover_containers = vec![run.account.root_id.clone(), contacts_id];
    if let Some(tid) = trash_id {
        discover_containers.push(tid);
    }
    for container_id in &discover_containers {
        let discovered = tracer.span(&format!("discover {container_id}"), || {
            let outcome = crawl_container_document_lane(
                run.store.db_mut(),
                rng,
                client,
                container_id,
                DOCUMENTS_APP_KIND,
                None,
                run.now_iso,
            )?;
            if let Some(failure) = outcome.lane_failure {
                return Err(CliError::Runtime(format!(
                    "failed to discover documents in container {container_id} (HTTP {}): {}",
                    failure.status, failure.error
                )));
            }
            Ok(outcome.discovered_document_ids)
        })?;

        for doc_id in discovered {
            let matches_folder = expected
                .get(&doc_id)
                .is_some_and(|f| f.expected_folder == *container_id);
            if !matches_folder {
                continue;
            }
            let Some(fixture) = expected.remove(&doc_id) else {
                continue;
            };
            let (att_count, bytes) = tracer
                .span(&format!("read {}", fixture.document.key), || {
                    verify_one_online_fixture(run, client, rng, &doc_id, container_id, &fixture)
                })?;
            verified_bytes += bytes;
            verified_attachments += att_count;
            if expected.is_empty() {
                break;
            }
        }
        if expected.is_empty() {
            break;
        }
    }

    if !expected.is_empty() {
        let missing: Vec<&str> = expected.values().map(|f| f.document.key.as_str()).collect();
        return Err(CliError::Seed(SeedError::VerificationFailed(format!(
            "Missing fixtures: {}",
            missing.join(", ")
        ))));
    }

    Ok(VerifySummary {
        documents: total_documents,
        attachments: verified_attachments,
        bytes: verified_bytes,
    })
}

fn find_contacts_container(
    account: &PersonalAccountContext,
    signing_sk: &[u8],
) -> Result<String, CliError> {
    let v1_slot = derive_contacts_system_slot_v1(signing_sk)?;
    let v2_slot = match account.sync.own_epoch1_encryption_secret_key.as_deref() {
        Some(secret_key) => Some(derive_contacts_system_slot_v2(secret_key)?),
        None => None,
    };
    account
        .containers
        .iter()
        .find(|c| {
            c.parent_id.as_deref() == Some(account.root_id.as_str())
                && (c.system_slot.as_deref() == Some(v1_slot.as_str())
                    || v2_slot
                        .as_deref()
                        .is_some_and(|s2| c.system_slot.as_deref() == Some(s2)))
        })
        .map(|c| c.id.clone())
        .ok_or_else(|| {
            CliError::Seed(SeedError::VerificationFailed(
                "Missing seeded Contacts folder.".to_owned(),
            ))
        })
}

fn find_trash_container(account: &PersonalAccountContext) -> Result<String, CliError> {
    let trash_slot = derive_organization_trash_system_slot(&account.author.organization_id);
    account
        .containers
        .iter()
        .find(|c| {
            c.parent_id.as_deref() == Some(account.root_id.as_str())
                && c.system_slot.as_deref() == Some(trash_slot.as_str())
        })
        .map(|c| c.id.clone())
        .ok_or_else(|| {
            CliError::Seed(SeedError::VerificationFailed(
                "Missing seeded Trash folder.".to_owned(),
            ))
        })
}

fn resolve_admitted_member_user_ids(
    account: &PersonalAccountContext,
    assets: &LoadedContinuityAssets,
    derived: &crate::io_ctx::DerivedIdentity,
    api_origin: &str,
) -> Result<StringMap<String>, CliError> {
    let owner_contact_id = assets.spec.owner.as_ref().map(|o| o.id.as_str());
    let mut needed_contacts = StringSet::new();
    let collect_from_files = |files: &[tearleads_engine::seed::spec::SeedFile],
                              out: &mut StringSet| {
        for file in files {
            if file.kind != "todo_list" {
                continue;
            }
            if let Some(ref rows) = file.rows {
                for row in rows {
                    if let Some(cid) = row.get("assigneeContact").map(str::trim)
                        && !cid.is_empty()
                        && owner_contact_id != Some(cid)
                    {
                        out.insert(cid.to_owned());
                    }
                }
            }
        }
    };
    collect_from_files(&assets.spec.files, &mut needed_contacts);
    if let Some(ref trash) = assets.spec.trash {
        collect_from_files(&trash.files, &mut needed_contacts);
    }
    if needed_contacts.is_empty() {
        return Ok(StringMap::new());
    }
    let Some(org_snap) = account.sync.principal_policy_snapshots.get(&(
        "organization".to_owned(),
        account.author.organization_id.clone(),
    )) else {
        return Ok(StringMap::new());
    };
    let mut resolved = StringMap::new();
    for contact_id in &needed_contacts {
        let phrase = derive_member_recovery_key(&derived.keys.signing_secret_key, contact_id)?;
        let member_derived = derive_identity_from_phrase(&phrase)?;
        if let Some(entry) = org_snap.projection.iter().find(|entry| {
            entry.identity_bundle_fingerprint
                == user_identity_bundle_fingerprint(
                    api_origin,
                    &entry.user_id,
                    &member_derived.keys.signing_public_key,
                    &member_derived.keys.encapsulation_public_key,
                )
        }) {
            resolved.insert(contact_id.clone(), entry.user_id.clone());
        }
    }
    Ok(resolved)
}

fn build_expected_fixtures(
    assets: &LoadedContinuityAssets,
    derived: &crate::io_ctx::DerivedIdentity,
    owner_user_id: &str,
    member_user_ids: &StringMap<String>,
    root_id: &str,
    contacts_id: &str,
    trash_id: Option<&str>,
) -> Result<BTreeMap<String, ExpectedFixture>, CliError> {
    let signing_sk = &derived.keys.signing_secret_key;
    let owner_contact_id = assets.spec.owner.as_ref().map(|o| o.id.as_str());
    let resolve_assignee = |contact_id: &str| -> Option<String> {
        if owner_contact_id == Some(contact_id) {
            Some(owner_user_id.to_owned())
        } else {
            member_user_ids.get(contact_id).cloned()
        }
    };
    let mut expected = BTreeMap::new();
    let enc_pub_b64 = encode_canonical_base64(&derived.keys.encapsulation_public_key);
    if let Some(owner_doc) =
        owner_seed_document(&assets.spec, Some(owner_user_id), Some(&enc_pub_b64))
    {
        let local_id = format!(
            "{SELF_CONTACT_LOCAL_ID_PREFIX}{}",
            derived.signing_fingerprint
        );
        let document_id = derive_stable_document_id(&local_id);
        let _ = expected.insert(
            document_id,
            ExpectedFixture {
                local_id,
                expected_folder: contacts_id.to_owned(),
                document: owner_doc,
            },
        );
    }
    for document in continuity_documents(&assets.spec)? {
        let local_id = seed_local_id(signing_sk, root_id, &assets.dataset_sha256, &document.key)?;
        let document_id = derive_stable_document_id(&local_id);
        let resolved = resolve_seed_document_for_account(
            &document,
            &document_id,
            "2026-01-01",
            &resolve_assignee,
        )?;
        let expected_folder = if resolved.kind == "contact" {
            contacts_id.to_owned()
        } else {
            root_id.to_owned()
        };
        let _ = expected.insert(
            document_id,
            ExpectedFixture {
                local_id,
                expected_folder,
                document: resolved,
            },
        );
    }
    if let Some(tid) = trash_id {
        for document in trash_seed_documents(&assets.spec)? {
            let local_id =
                seed_local_id(signing_sk, root_id, &assets.dataset_sha256, &document.key)?;
            let document_id = derive_stable_document_id(&local_id);
            let resolved = resolve_seed_document_for_account(
                &document,
                &document_id,
                "2026-01-01",
                &resolve_assignee,
            )?;
            let _ = expected.insert(
                document_id,
                ExpectedFixture {
                    local_id,
                    expected_folder: tid.to_owned(),
                    document: resolved,
                },
            );
        }
    }
    Ok(expected)
}

fn verify_one_online_fixture<H: HttpPort + ?Sized, K: ClockPort + ?Sized, R: RngPort + ?Sized>(
    run: &mut VerifyRun<'_>,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    document_id: &str,
    discovered_in: &str,
    fixture: &ExpectedFixture,
) -> Result<(usize, u64), CliError> {
    let crypto = PureRustBulkCrypto;
    let stored_local_id =
        find_document_by_server_id(run.store.db_mut(), DOCUMENTS_APP_KIND, document_id)?
            .map_or_else(|| fixture.local_id.clone(), |d| d.local_id);
    if matches!(
        run.account.sync.pull_single_document(
            &mut crate::online_sync_lanes::CliSyncPorts::new(
                run.store.db_mut(),
                client,
                &crypto,
                rng,
            ),
            &stored_local_id,
            document_id,
            run.now_iso,
        )?,
        DocumentSyncPassOutcome::TerminallyPurged
    ) {
        return Err(CliError::Runtime(format!(
            "Seed fixture {} ({document_id}) was terminally purged",
            fixture.document.key
        )));
    }
    let projection = run
        .account
        .sync
        .executor
        .cached_verified_doc_projection(document_id)
        .cloned()
        .ok_or_else(|| {
            CliError::Runtime(format!("Projection query omitted {}", fixture.document.key))
        })?;
    let doc_manifest = projection.get("documentManifest").ok_or_else(|| {
        SyncError::Protocol("document projection missing documentManifest".to_owned())
    })?;
    let placement_head = check_projection_placement(
        doc_manifest,
        &run.account.author.organization_id,
        discovered_in,
        &fixture.expected_folder,
        &fixture.document.key,
    )?;
    let doc_auth = run.account.sync.executor.current_document_authorization(
        tearleads_engine::sync::executor::VerifiedDocumentHeadRef::from_verified(&projection),
    )?;
    verify_pulled_fixture_content(
        run,
        client,
        &PulledFixtureVerification {
            document_id,
            stored_local_id: &stored_local_id,
            placement_head: &placement_head,
            projection: &projection,
            doc_auth: &doc_auth,
            fixture,
        },
    )
}
