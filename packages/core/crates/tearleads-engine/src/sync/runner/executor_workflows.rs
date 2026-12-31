//! High-level container/document/purge workflow methods of
//! [`crate::sync::runner::executor::DefaultSyncLaneExecutor`].

use loro::LoroDoc;
use serde_json::Value;
use tearleads_client::ports::{BulkCryptoPort, ClockPort, HttpPort, RngPort, StoragePort};

use crate::blobs::BlobStorePort;

use crate::sync::SyncError;
use crate::sync::deletions::purge::CommittedDocumentPurge;
use crate::sync::deletions::purge_placement::{DocumentPurgeOutcome, ExpectedPurgePlacement};
use crate::sync::documents::document_sync_types::DocumentWriteAuthorizationEvidence;
use crate::sync::proj::projections_citations::HeldProjectionCitations;
use crate::sync::runner::executor::{
    CreatedDocumentResult, DefaultSyncLaneExecutor, LocalDocumentPromoteOutcome,
    VerifiedContainerProjection,
};
use crate::sync::runner::executor_authz::{
    build_attachment_document_authorization, build_current_document_authorization,
};
use crate::sync::runner::executor_doc_adopt_cleanup::{HeldNote, is_freed_before_purge};
use crate::sync::runner::executor_doc_ops::{
    CreateDocumentInContainerInput, create_document_in_container,
};
use crate::sync::runner::executor_doc_promote::promote_local_document_in_container;
use crate::sync::runner::executor_doc_purge::{
    DocumentPurgeSubmitSpec, FetchPurgeProofSpec, fetch_and_verify_purge_proof_impl,
    submit_and_commit_document_purge,
};
use crate::sync::runner::executor_keys::{
    ContainerUnwrapRequest, verify_and_unwrap_container_impl,
};
use crate::sync::runner::executor_trust::fetch_and_verify_document_projection;
use crate::sync::runner::parse::{VerifiedContainerProjectionRef, VerifiedDocumentHeadRef};
use crate::sync::steps::attach::step_attach::{
    AttachmentSyncStepMachine, HydratedAttachmentDownload,
};
use crate::sync::steps::doc::step_doc::DocumentSyncStepMachine;
use crate::sync::steps::doc::step_doc_verify::VerifyDocumentHistoryStepMachine;
use crate::sync::steps::step_http::{
    run_step_machine_blocking, run_step_machine_blocking_with_blobs,
};
use crate::sync::transport::false_deletions::DeletionCheckOutcome;
use crate::sync::transport::http::SyncHttpClient;

/// Outcome of a single [`DefaultSyncLaneExecutor::sync_document_with_prefetch`] pass.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DocumentSyncPassOutcome {
    /// Document synced normally (live state materialized locally).
    Synced,
    /// Document was verified as terminally purged and torn down/detached locally.
    TerminallyPurged,
    /// A contradicted deletion record was checked instead of syncing live content.
    DeletionChecked(DeletionCheckOutcome),
}

/// Parameters for [`DefaultSyncLaneExecutor::verify_document_history`].
#[derive(Debug, Clone, Copy)]
pub struct VerifyDocumentHistoryParams<'a> {
    /// Local document app kind (e.g. `"documents"`).
    pub app_kind: &'a str,
    /// Local document identifier.
    pub local_id: &'a str,
    /// Remote server document identifier.
    pub document_id: &'a str,
    /// Current UTC ISO-8601 timestamp.
    pub now_iso: &'a str,
}

/// Optional prefetch and mode settings for
/// [`DefaultSyncLaneExecutor::sync_document_with_prefetch`].
#[derive(Debug, Clone, Default)]
pub struct DocumentSyncPrefetchOptions {
    /// Additional document IDs to prefetch in a batched writer-projection query.
    /// Unused for a folder's name document, which is asked for by its folder.
    pub extra_prefetch_doc_ids: Vec<String>,
    /// Additional `(container_id, metadata_document_id)` pairs to prefetch in a
    /// batched container metadata query.
    pub extra_prefetch_meta_containers: Vec<(String, String)>,
    /// When `true`, performs a read-only pull without pushing queued local edits,
    /// repairing ancestors, or rekeying stale bundles.
    pub pull_only: bool,
}

impl DefaultSyncLaneExecutor {
    /// Fetches, cryptographically verifies, checkpoints, and unwraps KEKs for `container_id`.
    ///
    /// # Errors
    /// Returns [`SyncError`] on HTTP failure, verification refusal, KEK unwrap,
    /// or SQLite checkpoint rollback/equivocation.
    #[allow(clippy::too_many_arguments)]
    pub fn verify_and_unwrap_container<
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
    >(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        held_citations: &mut HeldProjectionCitations,
        container_id: &str,
        recover_history_from_log: bool,
        now_iso: &str,
    ) -> Result<VerifiedContainerProjection, SyncError> {
        verify_and_unwrap_container_impl(
            self,
            storage,
            client,
            crypto,
            held_citations,
            ContainerUnwrapRequest {
                container_id,
                recover_history_from_log,
                now_iso,
            },
        )
    }

    /// Creates a new encrypted document linked to `container_id` via `POST /documents`.
    ///
    /// # Errors
    /// Returns [`SyncError`] on projection verification, wrapping/signing, HTTP, or SQLite failure.
    #[allow(clippy::too_many_arguments)]
    pub fn create_document<
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    >(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        rng: &mut R,
        held_citations: &mut HeldProjectionCitations,
        app_kind: &str,
        local_id: &str,
        container_id: &str,
        initial_doc: Option<&LoroDoc>,
        now_iso: &str,
    ) -> Result<CreatedDocumentResult, SyncError> {
        create_document_in_container(
            self,
            storage,
            client,
            rng,
            held_citations,
            CreateDocumentInContainerInput {
                app_kind,
                local_id,
                container_id,
                initial_doc,
                now_iso,
            },
        )
    }

    /// Promotes an existing local-only document (`documents.document_id IS NULL`)
    /// into `container_id` via `POST /documents` using `recovery_document_id` or
    /// `derive_stable_document_id(local_id)`.
    ///
    /// # Errors
    /// Returns [`SyncError`] on projection verification, wrapping/signing, HTTP, or SQLite failure.
    #[allow(clippy::too_many_arguments)]
    pub fn promote_local_document<
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    >(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        rng: &mut R,
        held_citations: &mut HeldProjectionCitations,
        app_kind: &str,
        local_id: &str,
        container_id: &str,
        now_iso: &str,
    ) -> Result<LocalDocumentPromoteOutcome, SyncError> {
        promote_local_document_in_container(
            self,
            storage,
            client,
            rng,
            held_citations,
            app_kind,
            local_id,
            container_id,
            None,
            now_iso,
        )
    }

    /// Promotes an existing local-only document using a pre-captured initial
    /// seed snapshot (used by tape-replayed WASM intent execution so concurrent
    /// user edits during an in-flight `POST /documents` cannot diverge replay).
    ///
    /// # Errors
    /// Returns [`SyncError`] on projection verification, wrapping/signing, HTTP, or SQLite failure.
    #[allow(clippy::too_many_arguments)]
    pub fn promote_local_document_with_frozen_seed<
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    >(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        rng: &mut R,
        held_citations: &mut HeldProjectionCitations,
        app_kind: &str,
        local_id: &str,
        container_id: &str,
        frozen_seed: Option<&crate::sync::documents::document_push::FrozenInitialSeed>,
        now_iso: &str,
    ) -> Result<LocalDocumentPromoteOutcome, SyncError> {
        promote_local_document_in_container(
            self,
            storage,
            client,
            rng,
            held_citations,
            app_kind,
            local_id,
            container_id,
            Some(
                crate::sync::documents::document_push_seed::FrozenSeedOverride::from_option(
                    frozen_seed,
                ),
            ),
            now_iso,
        )
    }

    /// Reads the document's verified head and, only if it is still where it is
    /// `expected` and still shown there, signs and submits
    /// `POST /documents/{document_id}/purge` and commits the returned terminal purge
    /// proof in SQLite. A note that is held for somebody else's document is freed from
    /// it and kept.
    ///
    /// # Errors
    /// Returns [`SyncError`] on projection verification, HTTP, signature, or SQLite failure.
    #[allow(clippy::too_many_arguments)]
    pub fn purge_document<
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    >(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        rng: &mut R,
        held_citations: &mut HeldProjectionCitations,
        app_kind: &str,
        local_id: &str,
        document_id: &str,
        expected: &ExpectedPurgePlacement,
        now_iso: &str,
    ) -> Result<DocumentPurgeOutcome, SyncError> {
        let head = fetch_and_verify_document_projection(
            self,
            storage,
            client,
            held_citations,
            document_id,
            now_iso,
        )?;
        let head_ref = VerifiedDocumentHeadRef::from_verified(&head);
        let note = HeldNote::new(app_kind, local_id, document_id);
        if is_freed_before_purge(self, storage, rng, client, note, head_ref, now_iso)? {
            return Ok(DocumentPurgeOutcome::Kept);
        }
        let shown_now = (client.requests_sent(), local_id, document_id);
        let expected = expected.of_document_at(storage, shown_now)?;
        submit_and_commit_document_purge(
            self,
            storage,
            client,
            rng,
            &DocumentPurgeSubmitSpec {
                app_kind,
                local_id,
                document_id,
                doc_projection: head_ref,
                expected: &expected,
                now_iso,
            },
        )
    }

    /// Fetches `GET /documents/{document_id}/purge`, resolves the purge event
    /// signer from trusted signers, verifies the proof, and commits the checkpoint.
    ///
    /// # Errors
    /// Returns [`SyncError`] on HTTP failure, untrusted/invalid signature,
    /// authorization failure, or checkpoint rollback/equivocation.
    #[allow(clippy::too_many_arguments)]
    pub fn fetch_and_verify_purge_proof<
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        K: ClockPort + ?Sized,
    >(
        &self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        app_kind: &str,
        document_id: &str,
        organization_id: &str,
        verified_container_projection: VerifiedContainerProjectionRef<'_>,
        checkpoint_manifest_hash: Option<&str>,
        now_iso: &str,
    ) -> Result<CommittedDocumentPurge, SyncError> {
        fetch_and_verify_purge_proof_impl(
            self,
            storage,
            client,
            &FetchPurgeProofSpec {
                app_kind,
                document_id,
                organization_id,
                verified_container_projection,
                checkpoint_manifest_hash,
                now_iso,
            },
        )
    }

    /// Builds verified [`DocumentWriteAuthorizationEvidence`] for the current
    /// head of a previously verified `DocumentWriterProjection`.
    ///
    /// # Errors
    /// Returns [`SyncError`] if `doc_projection` is malformed.
    pub fn current_document_authorization(
        &self,
        doc_projection: VerifiedDocumentHeadRef<'_>,
    ) -> Result<DocumentWriteAuthorizationEvidence, SyncError> {
        build_current_document_authorization(doc_projection, &self.group_policies)
    }

    /// Builds verified [`DocumentWriteAuthorizationEvidence`] anchored to a
    /// specific current or historical `document_manifest_hash` from a verified
    /// `DocumentWriterProjection` (for attachment bindings created before
    /// subsequent document link/unlink epochs).
    ///
    /// # Errors
    /// Returns [`SyncError`] if `doc_projection` is malformed or does not carry
    /// `document_manifest_hash`.
    pub fn attachment_document_authorization(
        &self,
        doc_projection: VerifiedDocumentHeadRef<'_>,
        document_manifest_hash: &str,
    ) -> Result<DocumentWriteAuthorizationEvidence, SyncError> {
        build_attachment_document_authorization(
            doc_projection,
            document_manifest_hash,
            &self.group_policies,
        )
    }

    /// Runs one complete `DocumentSync` lane pass synchronously over `client`,
    /// optionally batch-prefetching additional document projections or
    /// `(container_id, metadata_document_id)` pairs in the same query round trip.
    ///
    /// # Errors
    /// Returns [`SyncError`] on purge refusal, verification failure, HTTP error,
    /// crypto failure, or SQLite failure.
    #[allow(clippy::too_many_arguments)]
    pub fn sync_document_with_prefetch<S, H, C, K, R>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        rng: &mut R,
        held_citations: &mut HeldProjectionCitations,
        app_kind: &str,
        local_id: &str,
        document_id: &str,
        options: DocumentSyncPrefetchOptions,
        now_iso: &str,
    ) -> Result<DocumentSyncPassOutcome, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    {
        let mut machine = DocumentSyncStepMachine::new(app_kind, local_id, document_id)
            .with_prefetch_doc_ids(options.extra_prefetch_doc_ids)
            .with_prefetch_meta_containers(options.extra_prefetch_meta_containers)
            .with_pull_only(options.pull_only);
        run_step_machine_blocking(
            self,
            storage,
            client,
            crypto,
            rng,
            held_citations,
            now_iso,
            |deps, incoming| machine.step(deps, incoming),
        )?;
        Ok(machine.pass_outcome())
    }

    /// Runs a read-only `AttachmentSync` hydration pass synchronously over `client`
    /// (skipping pending uploads and removed-slot detaches) and returns every
    /// first-time attachment download persisted during hydration.
    ///
    /// # Errors
    /// Returns [`SyncError`] on purge refusal, verification failure, HTTP error,
    /// crypto failure, blob I/O error, or SQLite failure.
    #[allow(clippy::too_many_arguments)]
    pub fn hydrate_attachments_with_downloads<S, H, B, C, K, R>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        blob_store: &mut B,
        crypto: &C,
        rng: &mut R,
        held_citations: &mut HeldProjectionCitations,
        local_id: &str,
        document_id: &str,
        now_iso: &str,
    ) -> Result<Vec<HydratedAttachmentDownload>, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        B: BlobStorePort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    {
        let mut machine =
            AttachmentSyncStepMachine::new(local_id, document_id).with_hydrate_only(true);
        run_step_machine_blocking_with_blobs(
            self,
            storage,
            blob_store,
            client,
            crypto,
            rng,
            held_citations,
            now_iso,
            |deps, incoming| machine.step(deps, incoming),
        )?;
        Ok(machine.take_completed_downloads())
    }

    /// Streams and verifies a document's complete signed update history from
    /// `localVersionVector: null` via [`VerifyDocumentHistoryStepMachine`],
    /// backfilling `document_verified_attribution` when verified cleanly.
    ///
    /// # Errors
    /// Returns [`SyncError`] on HTTP, protocol, cryptographic, or SQLite failure.
    pub fn verify_document_history<S, H, C, K, R>(
        &mut self,
        storage: &mut S,
        client: &mut SyncHttpClient<'_, H, K>,
        crypto: &C,
        rng: &mut R,
        held_citations: &mut HeldProjectionCitations,
        params: VerifyDocumentHistoryParams<'_>,
    ) -> Result<Value, SyncError>
    where
        S: StoragePort + ?Sized,
        H: HttpPort + ?Sized,
        C: BulkCryptoPort + ?Sized,
        K: ClockPort + ?Sized,
        R: RngPort + ?Sized,
    {
        let mut machine = VerifyDocumentHistoryStepMachine::new(
            params.app_kind,
            params.local_id,
            params.document_id,
        );
        run_step_machine_blocking(
            self,
            storage,
            client,
            crypto,
            rng,
            held_citations,
            params.now_iso,
            |deps, incoming| machine.step(deps, incoming),
        )
    }
}
