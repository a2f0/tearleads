//! Which of the older document keys in a pulled page a sync pass may use.

use crate::sync::SyncError;
use crate::sync::documents::document_stale_heal_seal::extract_doc_org_id;
use crate::sync::documents::document_stale_heal_support::req_field;
use crate::sync::held_placements::VerifiedDocumentHeadRef;
use crate::sync::mutations::projection_verify_doc::verify_content_key_bundle;
use crate::sync::mutations::projection_verify_doc_key::KeyBundleEvidence;
use crate::sync::steps::doc::step_doc_parse::{ContentKeyBundleWire, ContentKeyBundlesWire};
use crate::sync::steps::policy::step_projection_checkpoints::{
    KeyingIncidentSubject, record_keying_security_incident,
};
use crate::sync::steps::step_http::{StepPorts, StepRuntimeDeps};
use crate::sync::trust::held_people::HeldPeople;

/// Refuses a page with an `older` key that no writer of the document signed, and
/// records a security incident. The projection, with the current key, was
/// verified when it was fetched.
///
/// A second key for an epoch is no reason to refuse one: after the server was
/// restored from a backup, a writer makes the keys again that it lost.
pub(in crate::sync) fn verify_older_document_keys<P: StepPorts>(
    deps: &mut StepRuntimeDeps<'_, P>,
    doc_head: VerifiedDocumentHeadRef<'_>,
    older: ContentKeyBundlesWire<'_>,
    held: &HeldPeople,
    extra_held: Option<&HeldPeople>,
) -> Result<(), SyncError> {
    if older.is_empty() {
        return Ok(());
    }
    let doc_projection = doc_head.as_projection();
    let document_id = req_field(doc_projection, "documentId", "document projection")?;
    let organization_id = extract_doc_org_id(doc_projection)?;
    let evidence = KeyBundleEvidence::of_verified_projection(doc_head, &organization_id)?;
    let signers = held.effective_signers_for_org(deps.exec, Some(&organization_id));
    let signers = match extra_held {
        Some(extra) if !extra.is_empty() => extra.signers_for_org(Some(&organization_id), &signers),
        _ => signers,
    };
    let verdict = older.as_slice().iter().try_for_each(|bundle| {
        verify_content_key_bundle(
            ContentKeyBundleWire::from_wire(bundle),
            document_id,
            &evidence,
            &signers,
            deps.exec.group_policies(),
        )
    });
    if let Err(err) = &verdict {
        let subject = KeyingIncidentSubject {
            trust_domain: Some(deps.env.api_origin),
            operation: "document.sync",
            object_kind: "document",
            object_id: Some(document_id),
            organization_id: Some(&organization_id),
        };
        record_keying_security_incident(deps.storage, &subject, err, deps.env.now_iso);
    }
    verdict
}
