//! Pulled fixture content, placement, and attachment verification helpers for
//! `tearleads verify-seed`.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort};
use tearleads_client::repos::documents::get_document;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::document_shape::list_document_attachments;
use tearleads_engine::seed::SeedError;
use tearleads_engine::seed::documents::{
    OWNER_SEED_DOCUMENT_KEY, continuity_seed_tag, prepare_continuity_attachments,
    with_continuity_avatar,
};
use tearleads_engine::seed::verify::{
    OnlineAttachmentVerifyAuth, OnlineAttachmentVerifyTarget, check_document_content_with_seed_tag,
    check_synced_placement, has_seed_placement, verify_document_attachments_online_with_resolver,
};
use tearleads_engine::sync::document_sync_wire::DocumentWriteAuthorizationEvidence;
use tearleads_engine::sync::executor::VerifiedDocumentHeadRef;
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::tail_settlement::reconstruct_document_from_storage;

use crate::cmd_verify_seed::{DOCUMENTS_APP_KIND, ExpectedFixture, VerifyRun};
use crate::error::CliError;

pub(crate) struct PulledFixtureVerification<'a> {
    pub(crate) document_id: &'a str,
    pub(crate) stored_local_id: &'a str,
    pub(crate) placement_head: &'a str,
    pub(crate) projection: &'a Value,
    pub(crate) doc_auth: &'a DocumentWriteAuthorizationEvidence,
    pub(crate) fixture: &'a ExpectedFixture,
}

pub(crate) fn verify_pulled_fixture_content<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    run: &mut VerifyRun<'_>,
    client: &mut SyncHttpClient<'_, H, K>,
    target: &PulledFixtureVerification<'_>,
) -> Result<(usize, u64), CliError> {
    let stored_doc = get_document(
        run.store.db_mut(),
        DOCUMENTS_APP_KIND,
        target.stored_local_id,
    )?;
    let doc = stored_doc.as_ref();
    check_synced_placement(
        &target.fixture.document.key,
        target.document_id,
        target.placement_head,
        doc.and_then(|d| d.document_id.as_deref()),
        doc.and_then(|d| d.access_state_hash.as_deref()),
    )?;
    let recon = reconstruct_document_from_storage(
        run.store.db_mut(),
        DOCUMENTS_APP_KIND,
        target.stored_local_id,
        run.account.own_peer_id,
    )?;
    if recon.checkpoint.is_none() && recon.tail_rows.is_empty() {
        return Err(CliError::Seed(SeedError::VerificationFailed(format!(
            "Missing stored content: {}",
            target.fixture.document.key
        ))));
    }
    let prepared = prepare_continuity_attachments(
        &target.fixture.local_id,
        &target.fixture.document,
        &run.assets.manifest_entries,
        run.asset_source,
    )?;
    let doc_with_avatar = with_continuity_avatar(&target.fixture.document, &prepared);
    let expected_seed_tag = continuity_seed_tag(&doc_with_avatar, &prepared);
    check_document_content_with_seed_tag(
        &doc_with_avatar,
        &expected_seed_tag,
        &prepared,
        &recon.doc,
        &run.account.author.signer_user_id,
    )?;
    let attachments_to_verify: Vec<_> = if target.fixture.document.key == OWNER_SEED_DOCUMENT_KEY {
        let live_slots: tearleads_core::canonical::StringSet =
            list_document_attachments(&recon.doc)
                .into_iter()
                .map(|a| a.slot_id)
                .collect();
        prepared
            .into_iter()
            .filter(|p| live_slots.contains(p.intent.slot_id.as_str()))
            .collect()
    } else {
        prepared
    };
    if attachments_to_verify.is_empty() {
        return Ok((0, 0));
    }
    let verified_bytes =
        verify_pulled_fixture_attachments(run, client, target, &attachments_to_verify)?;
    Ok((attachments_to_verify.len(), verified_bytes))
}

fn verify_pulled_fixture_attachments<H: HttpPort + ?Sized, K: ClockPort + ?Sized>(
    run: &mut VerifyRun<'_>,
    client: &mut SyncHttpClient<'_, H, K>,
    target: &PulledFixtureVerification<'_>,
    attachments_to_verify: &[tearleads_engine::seed::documents::PreparedAttachment],
) -> Result<u64, CliError> {
    let crypto = PureRustBulkCrypto;
    let container_ids_and_projs: Vec<(String, Value)> = run
        .account
        .container_projections
        .iter()
        .map(|(cid, proj)| (cid.clone(), proj.clone()))
        .collect();
    for (cid, proj) in &container_ids_and_projs {
        run.account.sync.ensure_container_kek_history(
            run.store.db_mut(),
            client,
            &crypto,
            cid,
            proj,
            run.now_iso,
        )?;
    }
    let keks_flat = run.account.sync.executor.known_container_keks().clone();
    let signers = run
        .account
        .sync
        .executor
        .signers_for_org(Some(&run.account.author.organization_id));
    let (db, blobs) = run.store.split_mut();
    let executor = &run.account.sync.executor;
    let doc_head = VerifiedDocumentHeadRef::from_verified(target.projection);
    Ok(verify_document_attachments_online_with_resolver(
        db,
        blobs,
        client,
        &crypto,
        &OnlineAttachmentVerifyTarget {
            local_id: target.stored_local_id,
            document_id: target.document_id,
            organization_id: &run.account.author.organization_id,
            fixture_key: &target.fixture.document.key,
            prepared: attachments_to_verify,
        },
        OnlineAttachmentVerifyAuth {
            document_authorization: target.doc_auth,
            signer_public_keys: signers.as_ref(),
            container_keks_by_epoch_id: &keks_flat,
            now_iso: run.now_iso,
        },
        |manifest_hash| executor.attachment_document_authorization(doc_head, manifest_hash),
    )?)
}

pub(crate) fn check_projection_placement(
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
