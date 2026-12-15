//! Continuity seed verification command (`tearleads verify-seed [--dataset-dir <dir>]`).

use std::collections::BTreeMap;
use std::path::Path;

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort};
use tearleads_client::repos::documents::{find_document_by_server_id, get_document};
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::seed::SeedError;
use tearleads_engine::seed::deterministic::{
    derive_contacts_system_slot_v1, derive_contacts_system_slot_v2, derive_stable_document_id,
    seed_local_id,
};
use tearleads_engine::seed::documents::{
    SeedDocument, continuity_documents, continuity_seed_tag, prepare_continuity_attachments,
    with_continuity_avatar,
};
use tearleads_engine::seed::spec::{LoadedContinuityAssets, load_continuity_assets};
use tearleads_engine::seed::verify::{
    check_document_content_with_seed_tag, check_synced_placement, has_seed_placement,
    verify_document_attachments_online,
};
use tearleads_engine::sync::SyncError;
use tearleads_engine::sync::containers::crawl_container_document_lane;
use tearleads_engine::sync::document_sync_wire::DocumentWriteAuthorizationEvidence;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::projections::query_document_writer_projections;
use tearleads_engine::sync::projections_wire::DecodedDocumentProjectionItem;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;
use tearleads_host::account_store::NativeAccountStore;
use tearleads_host::keychain::KeychainBackend;

use crate::args::GlobalOptions;
use crate::error::CliError;
use crate::io_ctx::{
    CliEnv, CliIo, HttpPortFactory, printable, resolve_api_origin, resolve_credential,
    with_authenticated_session,
};
use crate::online_sync_attachments::append_doc_manifest_container_paths;
use crate::online_sync_containers::verify_and_unwrap_container_path;
use crate::online_sync_docs::{PullVerifiedDocumentInput, verify_and_pull_document};
use crate::online_sync_keys::SyncKeyContext;
use crate::seed_assets::FsSeedAssetSource;
use crate::sync_transfer::{PersonalAccountContext, resolve_personal_account};
use crate::trace::Tracer;

const DOCUMENTS_APP_KIND: &str = "documents";

struct ExpectedFixture {
    local_id: String,
    expected_folder: String,
    document: SeedDocument,
}

struct VerifySummary {
    documents: usize,
    attachments: usize,
    bytes: u64,
}

struct VerifyRun<'a> {
    store: &'a mut NativeAccountStore,
    account: &'a mut PersonalAccountContext,
    asset_source: &'a mut FsSeedAssetSource,
    assets: &'a LoadedContinuityAssets,
    now_iso: &'a str,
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
                auth,
                &cred.derived,
                global.org.as_deref(),
                "verify-seed",
                &now_iso,
                tracer,
            )?;
            let mut run = VerifyRun {
                store: &mut store,
                account: &mut account,
                asset_source: &mut asset_source,
                assets: &assets,
                now_iso: &now_iso,
            };
            verify_all_fixtures(
                &mut run,
                client,
                &cred.derived.keys.signing_secret_key,
                tracer,
            )
        },
    );
    store.close_now();
    let summary = res?;
    io.write_stdout_line(&printable(&format!(
        "Verified {} documents, {} attachments and {} plaintext bytes.",
        summary.documents, summary.attachments, summary.bytes
    )))?;
    Ok(())
}

fn verify_all_fixtures<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    run: &mut VerifyRun<'_>,
    client: &mut SyncHttpClient<'_, H, K>,
    signing_sk: &[u8],
    tracer: &Tracer,
) -> Result<VerifySummary, CliError> {
    let contacts_id = find_contacts_container(run.account, signing_sk)?;
    let mut expected =
        build_expected_fixtures(run.assets, signing_sk, &run.account.root_id, &contacts_id)?;
    let total_documents = expected.len();
    let mut verified_attachments = 0_usize;
    let mut verified_bytes = 0_u64;

    let discover_containers = [run.account.root_id.clone(), contacts_id];
    for container_id in &discover_containers {
        let discovered = tracer.span(&format!("discover {container_id}"), || {
            let outcome = crawl_container_document_lane(
                run.store.db_mut(),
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
            let bytes = tracer.span(&format!("read {}", fixture.document.key), || {
                verify_one_online_fixture(run, client, &doc_id, container_id, &fixture)
            })?;
            verified_bytes += bytes;
            verified_attachments += fixture.document.attachments.len();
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
    let v2_slot = match account.keys.own_epoch1_encryption_secret_key.as_deref() {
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

fn build_expected_fixtures(
    assets: &LoadedContinuityAssets,
    signing_sk: &[u8],
    root_id: &str,
    contacts_id: &str,
) -> Result<BTreeMap<String, ExpectedFixture>, CliError> {
    let mut expected = BTreeMap::new();
    for document in continuity_documents(&assets.spec)? {
        let local_id = seed_local_id(signing_sk, root_id, &assets.dataset_sha256, &document.key)?;
        let document_id = derive_stable_document_id(&local_id);
        let expected_folder = if document.kind == "contact" {
            contacts_id.to_owned()
        } else {
            root_id.to_owned()
        };
        let _ = expected.insert(
            document_id,
            ExpectedFixture {
                local_id,
                expected_folder,
                document,
            },
        );
    }
    Ok(expected)
}

fn verify_one_online_fixture<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    run: &mut VerifyRun<'_>,
    client: &mut SyncHttpClient<'_, H, K>,
    document_id: &str,
    discovered_in: &str,
    fixture: &ExpectedFixture,
) -> Result<u64, CliError> {
    let batch = query_document_writer_projections(
        client,
        &[document_id.to_owned()],
        &mut run.account.keys.held_citations,
    )?;
    let projection = unwrap_verify_projection(batch.results, &fixture.document.key)?;
    let crypto = PureRustBulkCrypto;
    let verified_paths = verify_fixture_container_paths(
        &mut run.account.keys,
        run.store.db_mut(),
        client,
        crypto,
        &projection,
        run.now_iso,
    )?;
    let doc_manifest = projection.get("documentManifest").ok_or_else(|| {
        SyncError::Protocol("document projection missing documentManifest".to_owned())
    })?;
    let doc_kek_targets = projection.get("documentKekTargets").ok_or_else(|| {
        SyncError::Protocol("document projection missing documentKekTargets".to_owned())
    })?;
    let content_key_bundle = projection.get("contentKeyBundle").ok_or_else(|| {
        SyncError::Protocol("document projection missing contentKeyBundle".to_owned())
    })?;
    let history: &[Value] = projection
        .get("documentManifestHistory")
        .and_then(Value::as_array)
        .map_or(&[], Vec::as_slice);
    let placement_head = check_projection_placement(
        doc_manifest,
        &run.account.author.organization_id,
        discovered_in,
        &fixture.expected_folder,
        &fixture.document.key,
    )?;
    let stored_local_id =
        find_document_by_server_id(run.store.db_mut(), DOCUMENTS_APP_KIND, document_id)?
            .map_or_else(|| fixture.local_id.clone(), |d| d.local_id);
    let doc_auth = verify_and_pull_document(
        &mut run.account.keys,
        run.store.db_mut(),
        client,
        &crypto,
        &PullVerifiedDocumentInput {
            app_kind: DOCUMENTS_APP_KIND,
            local_id: &stored_local_id,
            document_id,
            organization_id: &run.account.author.organization_id,
            primary_container_id: discovered_in,
            own_peer_id: run.account.own_peer_id,
            doc_manifest,
            doc_manifest_history: history,
            doc_kek_targets,
            content_key_bundle,
            doc_projection: &projection,
            verified_paths: &verified_paths,
            materialize: true,
            now_iso: run.now_iso,
        },
    )?;
    verify_pulled_fixture_content(
        run,
        client,
        document_id,
        &stored_local_id,
        &placement_head,
        &doc_auth,
        fixture,
    )
}

fn unwrap_verify_projection(
    results: Vec<DecodedDocumentProjectionItem>,
    fixture_key: &str,
) -> Result<Value, CliError> {
    match results.into_iter().next() {
        Some(DecodedDocumentProjectionItem::Projection { projection, .. }) => Ok(projection),
        Some(DecodedDocumentProjectionItem::Failure { failure, .. }) => {
            Err(CliError::Runtime(format!(
                "Could not load projection for {fixture_key} (HTTP {}): {}",
                failure.status, failure.error
            )))
        }
        None => Err(CliError::Runtime(format!(
            "Projection query omitted {fixture_key}"
        ))),
    }
}

fn verify_fixture_container_paths<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    keys: &mut SyncKeyContext,
    storage: &mut impl tearleads_client::ports::StoragePort,
    client: &mut SyncHttpClient<'_, H, K>,
    crypto: PureRustBulkCrypto,
    projection: &Value,
    now_iso: &str,
) -> Result<Vec<Vec<Value>>, CliError> {
    let auth_paths_raw = projection
        .get("authorizingContainerPaths")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
        .ok_or_else(|| {
            SyncError::Protocol("document projection missing authorizingContainerPaths".to_owned())
        })?;
    let mut verified_paths = Vec::with_capacity(auth_paths_raw.len());
    for path_proj in auth_paths_raw {
        verified_paths.push(verify_and_unwrap_container_path(
            keys, storage, client, &crypto, path_proj, now_iso,
        )?);
    }
    append_doc_manifest_container_paths(
        keys,
        storage,
        client,
        projection,
        now_iso,
        &mut verified_paths,
    )?;
    Ok(verified_paths)
}

fn verify_pulled_fixture_content<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    run: &mut VerifyRun<'_>,
    client: &mut SyncHttpClient<'_, H, K>,
    document_id: &str,
    stored_local_id: &str,
    placement_head: &str,
    doc_auth: &DocumentWriteAuthorizationEvidence,
    fixture: &ExpectedFixture,
) -> Result<u64, CliError> {
    let crypto = PureRustBulkCrypto;
    let stored_doc = get_document(run.store.db_mut(), DOCUMENTS_APP_KIND, stored_local_id)?;
    let doc = stored_doc.as_ref();
    check_synced_placement(
        &fixture.document.key,
        document_id,
        placement_head,
        doc.and_then(|d| d.document_id.as_deref()),
        doc.and_then(|d| d.access_state_hash.as_deref()),
    )?;
    let recon = reconstruct_document_from_storage(
        run.store.db_mut(),
        DOCUMENTS_APP_KIND,
        stored_local_id,
        run.account.own_peer_id,
    )?;
    if recon.checkpoint.is_none() && recon.tail_rows.is_empty() {
        return Err(CliError::Seed(SeedError::VerificationFailed(format!(
            "Missing stored content: {}",
            fixture.document.key
        ))));
    }
    let prepared = prepare_continuity_attachments(
        &fixture.local_id,
        &fixture.document,
        &run.assets.manifest_entries,
        run.asset_source,
    )?;
    let doc_with_avatar = with_continuity_avatar(&fixture.document, &prepared);
    let expected_seed_tag = continuity_seed_tag(&doc_with_avatar, &prepared);
    check_document_content_with_seed_tag(
        &doc_with_avatar,
        &expected_seed_tag,
        &prepared,
        &recon.doc,
        &run.account.author.signer_user_id,
    )?;
    if prepared.is_empty() {
        return Ok(0);
    }
    let keks_flat = run.account.keys.flat_container_keks();
    let (db, blobs) = run.store.split_mut();
    let verified_bytes = verify_document_attachments_online(
        db,
        blobs,
        client,
        &crypto,
        stored_local_id,
        document_id,
        &run.account.author.organization_id,
        &fixture.document.key,
        &prepared,
        doc_auth,
        &run.account.keys.writer_public_keys,
        &keks_flat,
        run.now_iso,
    )?;
    Ok(verified_bytes)
}

fn check_projection_placement(
    doc_manifest: &Value,
    expected_org_id: &str,
    discovered_in: &str,
    expected_folder: &str,
    fixture_key: &str,
) -> Result<String, CliError> {
    let manifest_hash = doc_manifest
        .get("manifestHash")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let org_ok = doc_manifest
        .pointer("/state/organizationId")
        .and_then(Value::as_str)
        == Some(expected_org_id);
    let links: Vec<String> = doc_manifest
        .pointer("/state/linkedContainerIds")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect();
    manifest_hash
        .filter(|_| org_ok && has_seed_placement(&links, discovered_in, expected_folder))
        .map(str::to_owned)
        .ok_or_else(|| {
            CliError::Seed(SeedError::VerificationFailed(format!(
                "Could not verify seed creator and placement: {fixture_key}"
            )))
        })
}
