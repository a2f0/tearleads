//! Seeded document upload (`POST /documents` with inline `initialSync`)
//! shared by `restore-matrix-secrets` and `restore-keepass`.

use serde_json::Value;
use tearleads_client::ports::{ClockPort, HttpPort, RngPort, StoragePort};
use tearleads_client::projectors::project_document_state;
use tearleads_engine::blobs::PureRustBulkCrypto;
use tearleads_engine::crdt::document_shape::{
    DocumentRowAttribution, initialize_document_kind, list_document_rows, read_document_text,
    read_raw_structured_fields, to_projector_rows, upsert_document_row, write_structured_fields,
};
use tearleads_engine::crdt::{create_document_with_peer_id, export_all_updates};
use tearleads_engine::seed::document_builder::build_document_create_plan;
use tearleads_engine::sync::document_sync_wire::MAX_DOCUMENT_SYNC_REQUEST_BYTES;
use tearleads_engine::sync::document_write::{
    DocumentCreatePlanExpectation, create_document_on_server, random_uuid_v4,
};
use tearleads_engine::sync::http::SyncHttpClient;
use tearleads_engine::sync::mutations::ContainerMutationAuthor;
use tearleads_host::account_store::NativeAccountStore;

use crate::error::CliError;
use crate::io_ctx::random_peer_id;
use crate::secrets::documents::RestoreDocumentSpec;
use crate::sync_transfer::PersonalAccountContext;
use crate::sync_transfer_folders::derive_restore_document_id;
use crate::trace::Tracer;

/// Parameters for [`create_restored_documents`].
#[derive(Clone, Copy)]
pub(crate) struct RestoreDocumentsParams<'a> {
    pub(crate) documents: &'a [RestoreDocumentSpec],
    pub(crate) noun: &'a str,
    pub(crate) restore_folder_id: &'a str,
    pub(crate) scope: &'a str,
    pub(crate) now_iso: &'a str,
}

/// Creates each document in `params.documents` sequentially via `POST /documents`
/// with an inline `initialSync` encrypted Loro seed update.
pub(crate) fn create_restored_documents<H, K, R>(
    account: &PersonalAccountContext,
    store: &mut NativeAccountStore,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    params: &RestoreDocumentsParams<'_>,
    tracer: &Tracer,
) -> Result<usize, CliError>
where
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let total = params.documents.len();
    let mut created = 0_usize;
    for spec in params.documents {
        let ordinal = created + 1;
        let doc_id = derive_restore_document_id(
            &account.author.signer_secret_key,
            params.scope,
            params.restore_folder_id,
            ordinal,
            &spec.source_id,
        )?;
        let label = format!("{} {ordinal} of {total}", params.noun);
        tracer.span(&format!("create {label}"), || {
            let projection = account
                .container_projections
                .get(&spec.folder_id)
                .ok_or_else(|| {
                    CliError::Runtime(format!(
                        "Could not restore {label}: missing target folder projection."
                    ))
                })?;
            create_single_seeded_document(
                store.db_mut(),
                client,
                rng,
                &account.author,
                &SeededDocumentInput {
                    container_projection: projection,
                    document_id: &doc_id,
                    spec,
                    now_iso: params.now_iso,
                },
            )
            .map_err(|err| CliError::Runtime(format!("Could not restore {label}: {err}")))
        })?;
        created = ordinal;
    }
    Ok(created)
}

struct SeededDocumentInput<'a> {
    container_projection: &'a Value,
    document_id: &'a str,
    spec: &'a RestoreDocumentSpec,
    now_iso: &'a str,
}

fn create_single_seeded_document<S, H, K, R>(
    storage: &mut S,
    client: &mut SyncHttpClient<'_, H, K>,
    rng: &mut R,
    author: &ContainerMutationAuthor,
    input: &SeededDocumentInput<'_>,
) -> Result<(), CliError>
where
    S: StoragePort + ?Sized,
    H: HttpPort + ?Sized,
    K: ClockPort + ?Sized,
    R: RngPort + ?Sized,
{
    let loro_bytes =
        build_validated_seed_loro(rng, &author.signer_user_id, input.spec, input.now_iso)?;
    let plan = build_document_create_plan(
        &PureRustBulkCrypto,
        rng,
        input.container_projection,
        input.document_id,
        &loro_bytes,
        author,
        input.now_iso,
    )?;
    let serialized_len = serde_json::to_vec(&plan.request)
        .map_err(|e| CliError::Runtime(format!("failed to serialize create request: {e}")))?
        .len();
    if serialized_len > MAX_DOCUMENT_SYNC_REQUEST_BYTES {
        return Err(CliError::Runtime(
            "The initial document content must fit in one seeded create.".to_owned(),
        ));
    }
    let _ack = create_document_on_server(
        storage,
        client,
        &plan.request,
        &DocumentCreatePlanExpectation {
            expected_document_id: input.document_id,
            expected_content_key_epoch: 1,
            expected_bundle_digest: &plan.bundle_digest,
            expected_event_hash: &plan.event_hash,
            expected_manifest_hash: &plan.manifest_hash,
            expected_target_hash: &plan.target_hash,
            expected_seed_update_id: plan.seed_update_id.as_deref(),
        },
        None,
    )?;
    Ok(())
}

fn build_validated_seed_loro<R: RngPort + ?Sized>(
    rng: &mut R,
    user_id: &str,
    spec: &RestoreDocumentSpec,
    now_iso: &str,
) -> Result<Vec<u8>, CliError> {
    let peer_id = random_peer_id(rng)?;
    let doc =
        create_document_with_peer_id(peer_id).map_err(|e| CliError::Runtime(e.to_string()))?;
    initialize_document_kind(&doc, &spec.kind).map_err(|e| CliError::Runtime(e.to_string()))?;
    if !spec.fields.is_empty() {
        let patch: tearleads_core::canonical::StringMap<Option<String>> = spec
            .fields
            .iter()
            .map(|(k, v)| (k.clone(), Some(v.clone())))
            .collect();
        write_structured_fields(&doc, &patch).map_err(|e| CliError::Runtime(e.to_string()))?;
    }
    let attr = DocumentRowAttribution {
        user_id: user_id.to_owned(),
        at: now_iso.to_owned(),
    };
    for row in &spec.rows {
        let row_id = random_uuid_v4(rng)?;
        let row_map = tearleads_core::canonical::StringMap::from_pairs(
            row.iter().map(|(k, v)| (k.clone(), v.clone())),
        );
        upsert_document_row(&doc, &row_id, &row_map, &attr)
            .map_err(|e| CliError::Runtime(e.to_string()))?;
    }
    let raw_fields = read_raw_structured_fields(&doc);
    let rows = list_document_rows(&doc);
    let projected = project_document_state(
        &spec.kind,
        &read_document_text(&doc),
        &raw_fields,
        &to_projector_rows(&rows),
    );
    if !projected.field_validation_issues.is_empty() {
        return Err(CliError::Runtime(
            "Invalid initial document fields.".to_owned(),
        ));
    }
    let bytes = export_all_updates(&doc).map_err(|e| CliError::Runtime(e.to_string()))?;
    if bytes.is_empty() {
        return Err(CliError::Runtime(
            "Seeded creation requires initial content.".to_owned(),
        ));
    }
    Ok(bytes)
}
