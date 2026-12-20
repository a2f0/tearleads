//! Which attachments a document really has, and which keys really open them.
//!
//! A link signs the key of every attachment for the new folder. The server lists the
//! attachments, and an envelope names only its blob and its folder. So without these
//! checks, the server could list the key of any other attachment of that folder here.

use std::collections::BTreeSet;

use serde_json::Value;
use tearleads_client::ports::{
    BulkCryptoPort, ClockPort, HttpPort, PortError, RngPort, StoragePort,
};
use tearleads_client::repos::attachments::{
    list_attachment_blob_projections, list_pending_attachments,
};
use tearleads_client::repos::documents::find_document_by_server_id;
use tearleads_core::canonical::StringMap;
use tearleads_core::hash::sha256_bytes;
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};
use zeroize::Zeroizing;

use super::super::SyncError;
use super::super::attachments::{
    AttachmentBindingVerifyInput, BlobAttachmentSummaryWire, decrypt_blob_v2_bytes,
    download_encrypted_blob_bytes, list_document_attachments,
    verify_attachment_binding_and_write_header,
};
use super::super::executor_authz::build_attachment_document_authorization;
use super::super::executor_peer_collect::collect_missing_attachment_signer_users;
use super::super::executor_peer_warmup::{
    PeerChainWarmupStep, warm_pinned_root_signers_from_storage,
};
use super::super::hex_lower;
use super::super::http::SyncHttpClient;
use super::super::step_http::run_step_machine_blocking;
use super::super::step_recipient_refresh::MutationPorts;

/// An attachment that somebody who may write the document has bound to it.
pub(in crate::sync) struct BoundAttachment(BlobAttachmentSummaryWire);

impl BoundAttachment {
    pub(in crate::sync) const fn listed(&self) -> &BlobAttachmentSummaryWire {
        &self.0
    }
}

/// The attachments that go along with a document, and the keys that opened them.
#[derive(Default)]
pub(in crate::sync) struct LinkedAttachments {
    pub(in crate::sync) bound: Vec<BoundAttachment>,
    pub(in crate::sync) proven: ProvenKeys,
}

impl LinkedAttachments {
    /// Asks the server for the attachments of the document and checks each of them.
    /// Does not ask if this device knows that there are none, unless `ask_again`.
    ///
    /// # Errors
    /// Those of [`check_bindings`].
    pub(in crate::sync) fn read<S, H, K, C, R>(
        &mut self,
        ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
        document_id: &str,
        organization_id: &str,
        document: &Value,
        ask_again: bool,
        now_iso: &str,
    ) -> Result<(), SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        R: RngPort + ?Sized,
    {
        self.bound.clear();
        if !ask_again && is_known_to_have_none(ports.storage, document_id)? {
            return Ok(());
        }
        let listed = list_document_attachments(ports.client, document_id)?;
        if !listed.is_empty() {
            self.bound = check_bindings(
                ports,
                document_id,
                organization_id,
                document,
                listed,
                now_iso,
            )?;
        }
        Ok(())
    }
}

fn is_known_to_have_none<S: StoragePort + ?Sized>(
    storage: &mut S,
    document_id: &str,
) -> Result<bool, SyncError> {
    let Some(row) = find_document_by_server_id(storage, "documents", document_id)? else {
        return Ok(false);
    };
    if row.snapshot_end_version.is_empty() {
        return Ok(false);
    }
    for id in BTreeSet::from([row.local_id.as_str(), document_id]) {
        if !list_attachment_blob_projections(storage, id)?.is_empty()
            || !list_pending_attachments(storage, id)?.is_empty()
        {
            return Ok(false);
        }
    }
    Ok(true)
}

/// Checks every attachment in `listed`, as a download of it does. Loads the devices
/// of the people who signed, if this device does not know them yet.
///
/// # Errors
/// Returns [`SyncError::Keying`] or [`SyncError::Crypto`] if one of them is not bound
/// to the document, and the error of a request or the database.
fn check_bindings<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    document_id: &str,
    organization_id: &str,
    document: &Value,
    listed: Vec<BlobAttachmentSummaryWire>,
    now_iso: &str,
) -> Result<Vec<BoundAttachment>, SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    load_signers(ports, &listed, now_iso)?;
    let mut bound = Vec::with_capacity(listed.len());
    for binding in listed {
        let authorization = build_attachment_document_authorization(
            document,
            &binding.document_manifest_hash,
            ports.exec.group_policies(),
        )?;
        let _ = verify_attachment_binding_and_write_header(&AttachmentBindingVerifyInput {
            binding_id: &binding.binding_id,
            blob_id: &binding.blob_id,
            document_id,
            slot_id: &binding.slot_id,
            previous_binding_id: binding.previous_binding_id.as_deref(),
            document_manifest_hash: &binding.document_manifest_hash,
            organization_id,
            binding_event_bundle: &binding.binding_event,
            write_header: &binding.write_header,
            content_key_epoch: binding.content_key_epoch,
            blob_kek_targets: &binding.blob_kek_targets,
            write_authorization: &binding.write_authorization,
            document_authorization: &authorization,
            signer_public_keys: ports.exec.signer_public_keys(),
        })?;
        bound.push(BoundAttachment(binding));
    }
    Ok(bound)
}

fn load_signers<S, H, K, C, R>(
    ports: &mut MutationPorts<'_, '_, S, H, K, C, R>,
    listed: &[BlobAttachmentSummaryWire],
    now_iso: &str,
) -> Result<(), SyncError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    C: BulkCryptoPort + ?Sized,
    R: RngPort + ?Sized,
{
    let mut asked = BTreeSet::new();
    let mut warmup: Option<PeerChainWarmupStep> = None;
    run_step_machine_blocking(
        ports.exec,
        ports.storage,
        ports.client,
        ports.crypto,
        ports.rng,
        ports.held,
        now_iso,
        |deps, incoming| {
            let step = if let Some(step) = &mut warmup {
                step
            } else {
                let unknown = |known: &super::super::WriterKeyMap| -> Vec<String> {
                    let users = listed
                        .iter()
                        .flat_map(|it| collect_missing_attachment_signer_users(it, known));
                    users.collect::<BTreeSet<_>>().into_iter().collect()
                };
                let pinned = unknown(deps.exec.signer_public_keys());
                warm_pinned_root_signers_from_storage(deps, &pinned)?;
                let missing = unknown(deps.exec.signer_public_keys());
                warmup.insert(PeerChainWarmupStep::new(missing, &asked))
            };
            step.step(deps, incoming, &mut asked)
        },
    )
}

/// The keys that have opened their attachment, by blob.
#[derive(Default)]
pub(in crate::sync) struct ProvenKeys(StringMap<Zeroizing<[u8; 32]>>);

impl ProvenKeys {
    /// Refuses a `key` that does not open the attachment.
    ///
    /// Anybody can seal an envelope to a folder's public key. Whoever signs such a key
    /// for another folder takes the attachment away from the people there. Only the
    /// bytes tell, whose hash the author has signed.
    ///
    /// # Errors
    /// Returns [`SyncError::Keying`] for a false key, and a temporary error if the bytes
    /// cannot be read now.
    pub(in crate::sync) fn check<H, K, C>(
        &mut self,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        organization_id: &str,
        attachment: &BoundAttachment,
        key: &Zeroizing<[u8; 32]>,
    ) -> Result<(), SyncError>
    where
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
    {
        let binding = attachment.listed();
        let blob_id = binding.blob_id.as_str();
        if self.0.get(blob_id).is_some_and(|proven| **proven == **key) {
            return Ok(());
        }
        let (_, bytes) = download_encrypted_blob_bytes(client, blob_id, None).map_err(not_read)?;
        let signed_hash = binding.write_header.get("ciphertextHash");
        if signed_hash.and_then(Value::as_str) != Some(hex_lower(&sha256_bytes(&bytes)).as_str()) {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::HashMismatch,
                format!("the bytes of attachment {blob_id} are not those that its author signed"),
            )));
        }
        let epoch = binding.content_key_epoch;
        let _ = decrypt_blob_v2_bytes(crypto, key, organization_id, blob_id, epoch, &bytes)
            .map_err(|_| false_key(blob_id))?;
        let _ = self.0.insert(blob_id.to_owned(), key.clone());
        Ok(())
    }
}

fn false_key(blob_id: &str) -> SyncError {
    SyncError::Keying(KeyingRefusal::verification(
        KeyingVerificationCode::ObjectMismatch,
        format!("the key listed for attachment {blob_id} does not open it"),
    ))
}

/// A file that cannot be read now says nothing about the right to link the document,
/// which is how the answer to a change would be taken. So the change waits.
fn not_read(error: SyncError) -> SyncError {
    match error {
        SyncError::HttpStatus {
            status: 400 | 403 | 404 | 409 | 422,
            ..
        } => SyncError::Port(PortError::Network(format!(
            "an attachment could not be read: {error}"
        ))),
        other => other,
    }
}
