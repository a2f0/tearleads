//! Which served document keys a sync pass may use: before an edit is encrypted,
//! and before a pulled page is opened.

use std::collections::BTreeMap;

use serde_json::Value;
use tearleads_client::ports::{SqlQuery, SqlValue, StoragePort};
use tearleads_core::keying::{KeyingRefusal, KeyingVerificationCode};

use super::SyncError;
use super::document_stale_heal_seal::extract_doc_org_id;
use super::document_stale_heal_support::req_field;
use super::mutations::projection_verify_doc::verify_content_key_bundle;
use super::mutations::projection_verify_doc_key::KeyBundleEvidence;
use super::step_http::{StepPorts, StepRuntimeDeps};
use super::step_projection_checkpoints::record_keying_security_incident;

/// The bundle of the newest key that this device read the document with, if it
/// read any: nothing is stored for a document that only this device wrote to.
pub(super) fn load_pinned_content_key_bundle<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
) -> Option<Value> {
    let res = storage
        .exec(&SqlQuery {
            sql: r#"SELECT content_key_bundle FROM "documents" WHERE app_kind = ?1 AND local_id = ?2"#
                .to_owned(),
            bindings: vec![
                SqlValue::Text(app_kind.to_owned()),
                SqlValue::Text(local_id.to_owned()),
            ],
        })
        .ok()?;
    let SqlValue::Text(raw) = res.rows.first()?.columns.get("content_key_bundle")? else {
        return None;
    };
    serde_json::from_str::<Value>(raw).ok()
}

/// Refuses keys that the document's writers did not make, and records a security
/// incident: a second key for an epoch, and each of the `older` keys that a pull
/// serves beside the projection if no writer signed it.
/// The projection itself was verified when it was fetched.
pub(super) fn verify_served_document_keys<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    app_kind: &str,
    local_id: &str,
    doc_projection: &Value,
    older: &[Value],
) -> Result<(), SyncError> {
    let document_id = req_field(doc_projection, "documentId", "document projection")?;
    let organization_id = extract_doc_org_id(doc_projection)?;
    let one_key = refuse_replaced_key(deps.storage, app_kind, local_id, doc_projection, older);
    let verdict = one_key.and_then(|()| {
        if older.is_empty() {
            return Ok(());
        }
        let evidence = KeyBundleEvidence::of_verified_projection(doc_projection, &organization_id)?;
        older.iter().try_for_each(|bundle| {
            verify_content_key_bundle(
                bundle,
                document_id,
                &evidence,
                deps.exec.signer_public_keys(),
                deps.exec.group_policies(),
            )
        })
    });
    if let Err(err) = &verdict {
        record_keying_security_incident(
            deps.storage,
            Some(deps.env.api_origin),
            "document.sync",
            "document",
            Some(document_id),
            Some(&organization_id),
            err,
            deps.env.now_iso,
        );
    }
    verdict
}

/// A document has one key per epoch, whoever signed the bundles that carry it:
/// the one this device has read the document with, and those served now.
///
/// # Errors
/// Returns [`SyncError::Keying`] (`Equivocation`) if two of them differ.
pub(super) fn refuse_replaced_key<S: StoragePort + ?Sized>(
    storage: &mut S,
    app_kind: &str,
    local_id: &str,
    doc_projection: &Value,
    older: &[Value],
) -> Result<(), SyncError> {
    let current = doc_projection
        .get("contentKeyBundle")
        .ok_or_else(|| SyncError::protocol("document projection missing contentKeyBundle"))?;
    let pinned = load_pinned_content_key_bundle(storage, app_kind, local_id);
    let mut commitments = BTreeMap::new();
    for bundle in pinned.iter().chain([current]).chain(older) {
        let Some(epoch) = bundle.get("contentKeyEpoch").and_then(Value::as_u64) else {
            continue;
        };
        let commitment = bundle.get("contentKeyCommitment");
        if *commitments.entry(epoch).or_insert(commitment) != commitment {
            return Err(SyncError::Keying(KeyingRefusal::verification(
                KeyingVerificationCode::Equivocation,
                "document content-key bundle replaces the key that this device has for its epoch",
            )));
        }
    }
    Ok(())
}
